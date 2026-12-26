import { createHash } from "node:crypto";

export const taskIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function ownerFor(auth) {
  // Same identity as Board.actor, with the additional transport-mode check.
  if (auth?.mode !== "oauth" || typeof auth.clientId !== "string" ||
      !auth.clientId.trim() || auth.clientId.trim() === "unknown") throw Error("OAuth client required");
  return createHash("sha256").update(auth.clientId).digest("hex").slice(0, 24);
}

export class FallbackQueue {
  constructor(db) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS fallback_queue (
      task TEXT PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL, due INTEGER, body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS fallback_queue_due ON fallback_queue(owner, state, due, task);`);
    this.task = db.prepare("SELECT rev, body FROM tasks WHERE id=?");
    this.read = db.prepare("SELECT body FROM fallback_queue WHERE task=?");
    this.write = db.prepare(`INSERT INTO fallback_queue VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(task) DO UPDATE SET owner=excluded.owner, state=excluded.state,
      due=excluded.due, body=excluded.body`);
    this.active = db.prepare(`SELECT count(*) AS count
      FROM fallback_queue q JOIN tasks t ON t.id=q.task
      WHERE q.state IN ('running', 'blocked')
        AND json_extract(t.body,'$.owner')=q.owner
        AND json_extract(t.body,'$.state') IN ('claimed','running','failed','stopped','interrupted','review')`);
    this.waiting = db.prepare(`SELECT q.task AS id, t.rev, q.due AS retryAt
      FROM fallback_queue q JOIN tasks t ON t.id=q.task
      WHERE q.owner=? AND json_extract(t.body,'$.owner')=q.owner
        AND json_extract(t.body,'$.state') IN ('claimed','running','failed','stopped','interrupted','review')
        AND q.state='waiting' AND q.due<=? ORDER BY q.due, q.task LIMIT ?`);
  }

  deleteForTask(id) {
    if (typeof id !== "string" || !taskIdPattern.test(id)) return 0;
    return this.db.prepare("DELETE FROM fallback_queue WHERE task=?").run(id.toLowerCase()).changes;
  }

  forTask(auth, {id, rev}, change, afterChange=null) {
    const owner = ownerFor(auth);
    if (typeof id !== "string" || !taskIdPattern.test(id) || !Number.isSafeInteger(rev) || rev < 1) {
      throw Error("Invalid task ID or revision");
    }
    id = id.toLowerCase();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.task.get(id);
      const task = row && JSON.parse(row.body);
      if (!task || row.rev !== rev || task.owner !== owner) throw Error("Current task owner and revision required");
      const stored = this.read.get(id);
      const entry = stored && JSON.parse(stored.body);
      if (entry && entry.owner !== owner) throw Error("Fallback entry belongs to a prior assignee");
      const result = change(task, entry, () => this.active.get().count);
      if (result.entry) {
        const next = {...result.entry, owner};
        this.write.run(id, owner, next.state, next.retryAt ?? null, JSON.stringify(next));
      }
      const extra = afterChange?.(task, result) ?? {};
      this.db.exec("COMMIT");
      return {id, ...result.value, ...extra};
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  ready(auth, now, limit) {
    return this.waiting.all(ownerFor(auth), now, limit).map(row => ({...row}));
  }
}
