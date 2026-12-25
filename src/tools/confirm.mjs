// Dangerous shell-command confirmation guard.
//
// A dangerous command is not executed on first call. The guard creates a
// one-time pending record (bound to client_id + command hash, 5 minute TTL)
// and returns a confirmation code the AI must show the user; re-calling with
// confirm_code after user approval executes exactly once. In parallel a
// desktop popup (Windows Forms, topmost, 120s auto-deny) lets the local user
// approve; after popup approval, re-calling the same command executes once.
// Either channel approves. Audit events record only category + client_id,
// never the command text.

import { spawn } from "node:child_process";
import crypto from "node:crypto";

const IS_WIN = process.platform === "win32";
export const CONFIRM_TTL_MS = 5 * 60_000;
export const POPUP_TIMEOUT_MS = 120_000;

// Match a command name at a command position: start of string or after a
// shell separator, allowing an optional path prefix and .exe suffix. This
// keeps mere mentions (echo rm, Get-Content del.txt) from matching.
function cmd(names) {
  const alt = names.join("|");
  return new RegExp(
    String.raw`(?:^|[;&|\n({]\s*)(?:[a-z]:\\[^\s;&|]*\\)?(?:${alt})(?:\.exe)?(?=$|[\s;&|)])`,
    "i",
  );
}

// PowerShell cmdlets can also appear after a pipe or in a script block; the
// command-position anchor above already covers ";", "&", "|" and "(".
export const DANGEROUS_RULES = [
  {
    category: "delete",
    label: "删除文件/目录",
    re: cmd(["del", "erase", "rd", "rmdir", "rm", "remove-item", "clear-content", "remove-itemproperty"]),
  },
  {
    category: "disk",
    label: "格式化/磁盘操作",
    re: new RegExp(
      String.raw`(?:^|[;&|\n({]\s*)(?:format(?:\.com)?(?=\s+[a-z]:)|diskpart(?:\.exe)?(?=$|[\s;&|)])|clear-disk|initialize-disk|format-volume|remove-partition|resize-partition)`,
      "i",
    ),
  },
  {
    category: "shutdown",
    label: "关机/重启/注销",
    re: cmd(["shutdown", "restart-computer", "stop-computer", "logoff"]),
  },
  {
    category: "registry",
    label: "注册表修改/删除",
    re: new RegExp(
      String.raw`(?:^|[;&|\n({]\s*)(?:reg(?:\.exe)?\s+(?:delete|add|import|restore)\b|remove-itemproperty|set-itemproperty|new-itemproperty)`,
      "i",
    ),
  },
  {
    category: "kill",
    label: "结束进程",
    re: cmd(["taskkill", "stop-process", "kill"]),
  },
  {
    category: "scheduled-task",
    label: "计划任务删除/修改",
    re: new RegExp(
      String.raw`(?:schtasks(?:\.exe)?\s+\/(?:delete|create|change)\b|unregister-scheduledtask|disable-scheduledtask)`,
      "i",
    ),
  },
  {
    category: "users-permissions",
    label: "用户/权限修改",
    re: new RegExp(
      String.raw`(?:\bnet\s+(?:user|localgroup)\b|\bicacls\b[^\n;&|]*\/(?:grant|deny|setowner|remove)\b|\btakeown\b|\bnet\s+accounts\b)`,
      "i",
    ),
  },
  {
    category: "git-destructive",
    label: "Git 破坏性操作",
    re: new RegExp(
      String.raw`\bgit\s+(?:clean\b|reset\s+--hard\b|push\b[^\n;&|]*(?:--force\b|--force-with-lease\b|\s-f\b)|branch\s+-D\b|checkout\s+--\s|restore\s+\.)`,
      "i",
    ),
  },
  {
    category: "encoded-exec",
    label: "编码/下载执行",
    re: new RegExp(
      String.raw`(?:\s-(?:encodedcommand|enc|e)\s+[a-z0-9+/=]{20,}|\binvoke-expression\b|(?:^|[;&|\n({]\s*)iex(?=$|[\s;&|)])|\bdownloadstring\b|\bcertutil(?:\.exe)?\s+-(?:decode|urlcache)\b|\bbitsadmin\s+\/transfer\b|\bmshta(?:\.exe)?\b|start-process\b[^\n;&|]*-verb\s+runas\b)`,
      "i",
    ),
  },
  {
    category: "service",
    label: "系统服务停止/修改",
    re: new RegExp(
      String.raw`(?:stop-service|set-service|restart-service|(?:^|[;&|\n({]\s*)sc(?:\.exe)?\s+(?:delete|config|stop)\b)`,
      "i",
    ),
  },
  {
    category: "firewall-network",
    label: "防火墙/网络配置修改",
    re: new RegExp(
      String.raw`(?:\bnetsh\s+advfirewall\b[^\n;&|]*\b(?:set|add|delete)\b|\bdisable-netadapter\b|\bset-netfirewallprofile\b|\bbcdedit\b)`,
      "i",
    ),
  },
];

// Remove quoted strings so echo "rm" / Write-Output 'del x' do not match,
// while del "file.txt" still matches on the command name itself.
function stripQuoted(command) {
  return command
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"\\]|\\.|"")*"/g, '""');
}

export function classifyDangerous(command) {
  if (typeof command !== "string") return null;
  const probe = stripQuoted(command);
  for (const rule of DANGEROUS_RULES) {
    if (rule.re.test(probe)) return { category: rule.category, label: rule.label };
  }
  return null;
}

function hashCommand(clientId, command) {
  return crypto.createHash("sha256").update(clientId + "\0" + command).digest("hex");
}

function makeCode() {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(8);
  let out = "";
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

function summarize(command) {
  const oneLine = command.replace(/\s+/g, " ").trim();
  return oneLine.length > 300 ? oneLine.slice(0, 300) + "…" : oneLine;
}

/**
 * Default desktop popup: Windows Forms dialog, topmost, Yes/No buttons,
 * auto-deny after POPUP_TIMEOUT_MS. Resolves true only on explicit Yes.
 * Command summary travels via environment variable, never interpolated
 * into the script text.
 */
export function showConfirmPopup({ summary, label, clientId, onSpawn = null }) {
  if (!IS_WIN) return Promise.resolve(false);
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "$form = New-Object System.Windows.Forms.Form",
    "$form.Text = 'MCP ' + [char]0x5371 + [char]0x9669 + [char]0x64CD + [char]0x4F5C + [char]0x786E + [char]0x8BA4",
    "$form.Size = New-Object System.Drawing.Size(560, 260)",
    "$form.StartPosition = 'CenterScreen'",
    "$form.TopMost = $true",
    "$form.FormBorderStyle = 'FixedDialog'",
    "$form.MaximizeBox = $false; $form.MinimizeBox = $false",
    "$label = New-Object System.Windows.Forms.Label",
    "$label.Text = $env:MCP_CONFIRM_TEXT",
    "$label.Location = New-Object System.Drawing.Point(16, 14)",
    "$label.Size = New-Object System.Drawing.Size(512, 140)",
    "$form.Controls.Add($label)",
    "$yes = New-Object System.Windows.Forms.Button",
    "$yes.Text = [char]0x662F",
    "$yes.Location = New-Object System.Drawing.Point(300, 176)",
    "$yes.Size = New-Object System.Drawing.Size(100, 36)",
    "$yes.DialogResult = [System.Windows.Forms.DialogResult]::Yes",
    "$form.Controls.Add($yes)",
    "$no = New-Object System.Windows.Forms.Button",
    "$no.Text = [char]0x5426",
    "$no.Location = New-Object System.Drawing.Point(416, 176)",
    "$no.Size = New-Object System.Drawing.Size(100, 36)",
    "$no.DialogResult = [System.Windows.Forms.DialogResult]::No",
    "$form.Controls.Add($no)",
    "$form.AcceptButton = $no",
    "$form.CancelButton = $no",
    "$timer = New-Object System.Windows.Forms.Timer",
    `$timer.Interval = ${POPUP_TIMEOUT_MS}`,
    "$timer.Add_Tick({ $timer.Stop(); $form.DialogResult = [System.Windows.Forms.DialogResult]::No; $form.Close() })",
    "$timer.Start()",
    "$result = $form.ShowDialog()",
    "if ($result -eq [System.Windows.Forms.DialogResult]::Yes) { exit 0 } else { exit 1 }",
  ].join("; ");
  const text =
    `AI 客户端请求执行危险操作（${label}）：\n\n${summary}\n\n客户端：${clientId}\n` +
    `点「是」批准执行一次；点「否」或 ${POPUP_TIMEOUT_MS / 1000} 秒不操作则拒绝。`;
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (!done) {
        done = true;
        resolve(v);
      }
    };
    let child;
    try {
      child = spawn(
        "powershell.exe",
        ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-Command", script],
        {
          windowsHide: false,
          stdio: "ignore",
          env: { ...process.env, MCP_CONFIRM_TEXT: text },
        },
      );
    } catch {
      finish(false);
      return;
    }
    // Report the popup process so the guard can close exactly this dialog
    // when the user approves via confirm code instead. cancel() only ever
    // kills the child spawned here (identity-checked by pid), never by name.
    const popupPid = child.pid;
    const popupStartedAt = Date.now();
    try {
      onSpawn?.({
        pid: popupPid,
        startedAt: popupStartedAt,
        cancel: () => {
          if (done || child.pid !== popupPid || child.exitCode !== null) return false;
          try {
            child.kill();
          } catch {
            return false;
          }
          finish(false);
          return true;
        },
      });
    } catch {}
    const killer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      finish(false);
    }, POPUP_TIMEOUT_MS + 10_000);
    child.on("error", () => {
      clearTimeout(killer);
      finish(false);
    });
    child.on("close", (code) => {
      clearTimeout(killer);
      finish(code === 0);
    });
  });
}

export class DangerousCommandGuard {
  constructor({
    enabled = true,
    popupEnabled = true,
    ttlMs = CONFIRM_TTL_MS,
    audit = null,
    popupFn = showConfirmPopup,
    now = () => Date.now(),
  } = {}) {
    this.enabled = enabled;
    this.popupEnabled = popupEnabled;
    this.ttlMs = ttlMs;
    this.audit = audit;
    this.popupFn = popupFn;
    this.now = now;
    this.pending = new Map();
  }

  configure({ enabled, popupEnabled, audit } = {}) {
    if (enabled !== undefined) this.enabled = enabled;
    if (popupEnabled !== undefined) this.popupEnabled = popupEnabled;
    if (audit !== undefined) this.audit = audit;
  }

  log(event, category, clientId) {
    try {
      this.audit?.log({ event, category, client_id: clientId });
    } catch {}
  }

  // Close the desktop popup belonging to this record, if still open.
  // Only the exact process this guard spawned is terminated.
  cancelPopup(rec) {
    const cancel = rec?.popupCancel;
    if (!cancel) return false;
    rec.popupCancel = null;
    rec.popupPid = null;
    try {
      return cancel() === true;
    } catch {
      return false;
    }
  }

  prune() {
    const t = this.now();
    for (const [key, rec] of this.pending) {
      if (rec.expires <= t) {
        this.cancelPopup(rec);
        this.pending.delete(key);
      }
    }
  }

  blockText(rec, command) {
    return [
      "⚠️ 危险操作已拦截，尚未执行。",
      `原因：${rec.label}（${rec.category}）`,
      `命令摘要：${summarize(command)}`,
      `一次性确认码：${rec.code}（${Math.round(this.ttlMs / 60000)} 分钟内有效，只能用一次）`,
      "AI 必须先向用户展示上面的命令摘要和原因，取得用户明确批准后，",
      "再带 confirm_code 参数重新调用同一条命令。不得自行批准。",
      this.popupEnabled
        ? "同时已在电脑桌面弹出确认框；用户在弹窗点「是」后，重新调用同一命令（可不带码）也会执行。"
        : "桌面弹窗确认当前已关闭，只能用确认码批准。",
    ].join("\n");
  }

  /**
   * Returns { allow: true } or { allow: false, text }.
   */
  check({ clientId = "unknown", command, confirmCode = null }) {
    if (!this.enabled) return { allow: true };
    const hit = classifyDangerous(command);
    if (!hit) return { allow: true };

    this.prune();
    const key = hashCommand(clientId, command);
    const rec = this.pending.get(key);

    if (rec) {
      if (rec.approved) {
        // Popup approval already voided the confirm code; execute once
        // whether or not the (now meaningless) code is presented.
        this.pending.delete(key);
        this.log("dangerous_approved_popup_execute", rec.category, clientId);
        return { allow: true };
      }
      if (confirmCode) {
        const given = String(confirmCode).trim().toUpperCase();
        const ok =
          given.length === rec.code.length &&
          crypto.timingSafeEqual(Buffer.from(given), Buffer.from(rec.code));
        if (ok) {
          this.pending.delete(key);
          // Verbal/code approval: close the desktop popup still on screen.
          this.cancelPopup(rec);
          this.log("dangerous_approved_code", rec.category, clientId);
          return { allow: true };
        }
        rec.attempts += 1;
        this.log("dangerous_rejected_bad_code", rec.category, clientId);
        if (rec.attempts >= 3) {
          this.cancelPopup(rec);
          this.pending.delete(key);
        }
        return {
          allow: false,
          text:
            "⚠️ 确认码错误，命令未执行。" +
            (rec.attempts >= 3
              ? "错误次数过多，待确认记录已作废；如仍需执行，请重新调用命令获取新确认码，并先取得用户批准。"
              : "请向用户核对确认码后再试。"),
        };
      }
      // Still pending (popup may be on screen): re-show the same code.
      return { allow: false, text: this.blockText(rec, command) };
    }

    if (confirmCode) {
      this.log("dangerous_rejected_no_record", hit.category, clientId);
      return {
        allow: false,
        text:
          "⚠️ 没有对应的待确认记录（确认码可能已过期、已使用，或命令与批准时不一致），命令未执行。" +
          "请不带 confirm_code 重新调用以获取新的确认码，并先取得用户批准。",
      };
    }

    const fresh = {
      code: makeCode(),
      category: hit.category,
      label: hit.label,
      expires: this.now() + this.ttlMs,
      approved: false,
      attempts: 0,
      popupPid: null,
      popupStartedAt: null,
      popupCancel: null,
    };
    this.pending.set(key, fresh);
    this.log("dangerous_blocked", hit.category, clientId);

    if (this.popupEnabled) {
      Promise.resolve(
        this.popupFn({
          summary: summarize(command),
          label: hit.label,
          clientId,
          onSpawn: ({ pid, startedAt, cancel }) => {
            if (this.pending.get(key) !== fresh) {
              try { cancel(); } catch {}
              return;
            }
            fresh.popupPid = pid;
            fresh.popupStartedAt = startedAt;
            fresh.popupCancel = cancel;
          },
        }),
      )
        .then((approved) => {
          const current = this.pending.get(key);
          if (!current || current !== fresh) return;
          current.popupCancel = null;
          current.popupPid = null;
          if (approved) {
            current.approved = true;
            current.code = null; // popup approval voids the confirm code
            this.log("dangerous_approved_popup", hit.category, clientId);
          } else {
            this.pending.delete(key);
            this.log("dangerous_rejected_popup", hit.category, clientId);
          }
        })
        .catch(() => {});
    }

    return { allow: false, text: this.blockText(fresh, command) };
  }
}

// Module-level singleton: the MCP server is rebuilt per request in stateless
// mode, so pending confirmations must live outside registerAllTools.
let sharedGuard = null;
export function getSharedGuard(options = {}) {
  if (!sharedGuard) {
    sharedGuard = new DangerousCommandGuard(options);
  } else {
    sharedGuard.configure(options);
  }
  return sharedGuard;
}
