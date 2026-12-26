import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const OWNER_APPROVAL_TTL_MS = 15 * 60_000;

const hash = value => createHash("sha256").update(value).digest("hex");
const sameHash = (a, b) =>
  typeof a === "string" && typeof b === "string" && a.length === b.length &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Owner authorization for cross-session Web-AI takeover.
 *
 * A takeover request first creates a short-lived, server-persisted challenge
 * bound to task/rev/old generation/target actor/target OAuth session. The
 * project owner approves out of band by placing a JSON file containing the
 * challenge nonce in <collaboration-home>/owner-approvals/<task-id>.json on
 * the local machine. An MCP client's own statement is never authorization.
 * Approval is single-use: the nonce row is deleted in the same SQLite
 * transaction that issues the lease. The file is cleaned up after commit.
 *
 * Security boundary: this separates ordinary MCP task operations from an
 * owner-local approval action. It is not system-level isolation from a
 * principal who already has local administrator shell access.
 */
export class TakeoverApprovalStore {
  constructor(board) {
    this.board = board;
    this.dir = path.join(board.home, "owner-approvals");
    board.db.exec(`CREATE TABLE IF NOT EXISTS takeover_requests(
      task TEXT NOT NULL, target_actor TEXT NOT NULL, target_session TEXT NOT NULL,
      rev INTEGER NOT NULL, generation TEXT NOT NULL, nonce_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY(task,target_actor,target_session))`);
  }

  approvalPath(taskId) {
    if (!/^[0-9a-f-]{36}$/i.test(taskId)) throw Error("Invalid task id");
    return path.join(this.dir, taskId + ".json");
  }

  request(task, { targetActor, targetSession }) {
    if (!targetSession) {
      throw Error(
        "Cross-session takeover requires a distinguishable OAuth grant-family session; " +
        "reconnect with a fresh authorization or use manual owner recovery.");
    }
    const now = this.board.clock();
    const nonce = randomBytes(24).toString("base64url");
    const expiresAt = now + OWNER_APPROVAL_TTL_MS;
    this.board.db.prepare(`INSERT INTO takeover_requests
      (task,target_actor,target_session,rev,generation,nonce_hash,expires_at,created_at)
      VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(task,target_actor,target_session) DO UPDATE SET
        rev=excluded.rev,generation=excluded.generation,nonce_hash=excluded.nonce_hash,
        expires_at=excluded.expires_at,created_at=excluded.created_at`)
      .run(task.id, targetActor, targetSession, task.rev, task.lease.generation,
        hash(nonce), expiresAt, now);
    return {
      approvalRequired: true,
      taskId: task.id,
      rev: task.rev,
      generation: task.lease.generation,
      targetActor,
      targetSession,
      nonce,
      expiresAt: new Date(expiresAt).toISOString(),
      approvalFile: this.approvalPath(task.id),
      manualRecovery:
        "Project owner: verify the old Web AI session has stopped and inspect the worktree/checkpoint, " +
        "then locally write the approval JSON shown in approvalTemplate to approvalFile and retry collab_takeover. " +
        "Do not ask an MCP client to create this file as a substitute for owner approval.",
      approvalTemplate: {
        version: 1,
        taskId: task.id,
        rev: task.rev,
        generation: task.lease.generation,
        targetActor,
        targetSession,
        nonce,
        expiresAt: new Date(expiresAt).toISOString(),
      },
      securityBoundary:
        "Lease protection controls controlled MCP task operations; it is not system-level isolation " +
        "from a principal with local administrator access.",
    };
  }

  /** Read-only validation. Returns the nonce hash to bind the later commit. */
  validate(task, { targetActor, targetSession }) {
    if (!targetSession) return false;
    const row = this.board.db.prepare(`SELECT * FROM takeover_requests
      WHERE task=? AND target_actor=? AND target_session=?`)
      .get(task.id, targetActor, targetSession);
    if (!row) return false;
    const file = this.approvalPath(task.id);
    let approval;
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 8192 ||
          fs.realpathSync(this.dir) !== this.dir || fs.realpathSync(file) !== file) return false;
      approval = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch { return false; }
    const now = this.board.clock();
    const expiry = Date.parse(approval?.expiresAt ?? "");
    const valid =
      approval?.version === 1 &&
      approval.taskId === task.id &&
      approval.rev === task.rev && row.rev === task.rev &&
      approval.generation === task.lease?.generation && row.generation === task.lease?.generation &&
      approval.targetActor === targetActor &&
      approval.targetSession === targetSession &&
      Number.isSafeInteger(expiry) && expiry > now && expiry <= row.expires_at &&
      row.expires_at > now &&
      typeof approval.nonce === "string" && sameHash(hash(approval.nonce), row.nonce_hash);
    if (!valid) return false;
    return row.nonce_hash;
  }

  // Caller holds the same transaction as the task revision update. A rollback
  // restores the nonce; a concurrent or changed approval cannot be consumed.
  consume(task, target, expectedHash) {
    if (!expectedHash || !sameHash(this.validate(task, target), expectedHash)) return false;
    return this.board.db.prepare(`DELETE FROM takeover_requests
      WHERE task=? AND target_actor=? AND target_session=? AND nonce_hash=?`)
      .run(task.id, target.targetActor, target.targetSession, expectedHash).changes === 1;
  }

  cleanup(task, nonceHash) {
    const file = this.approvalPath(task.id);
    try {
      if (fs.realpathSync(this.dir) !== this.dir || fs.realpathSync(file) !== file ||
          !fs.lstatSync(file).isFile() || fs.lstatSync(file).size > 8192) return;
      const approval = JSON.parse(fs.readFileSync(file, "utf8"));
      if (typeof approval?.nonce === "string" && sameHash(hash(approval.nonce), nonceHash)) {
        fs.renameSync(file, file + ".consumed-" + nonceHash.slice(0, 16));
      }
    } catch { /* Stale file cannot authorize another lease: nonce row is gone. */ }

  }
}
