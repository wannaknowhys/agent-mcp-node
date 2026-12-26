import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

// A separate SQLite file provides an OS-backed, crash-released lock without
// touching board.sqlite. Never unlink this file, even after a crash: another
// process could already hold the lock on that same file.
export function acquireBoardInstance(home) {
  fs.mkdirSync(home, { recursive: true });
  const canonicalHome = fs.realpathSync(home);
  const db = new DatabaseSync(path.join(canonicalHome, "instance.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
  } catch (cause) {
    db.close();
    const error = new Error("Cannot acquire exclusive collaboration data-directory lock", { cause });
    error.code = "ECOLLABLOCK";
    throw error;
  }
  let released = false;
  return {
    home: canonicalHome,
    id: randomUUID(),
    release() {
      if (released) return;
      released = true;
      // Closing the connection rolls back the empty transaction and releases
      // its OS file locks. The OS also releases them on abnormal termination.
      db.close();
    },
  };
}
