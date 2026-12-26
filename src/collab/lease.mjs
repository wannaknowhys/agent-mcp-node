import { createHash, randomUUID } from "node:crypto";

export const DEFAULT_LEASE_MS = 10 * 60_000;

export function requireActor(who) {
  if (typeof who !== "string" || !/^[a-f0-9]{24}$/.test(who))
    throw Error("OAuth actor required");
}

/**
 * A lease session is one OAuth grant family, not merely an OAuth client.
 * Refresh-token rotation keeps the family; a fresh authorization creates a
 * different family. Only a domain-separated hash is persisted.
 */
export function sessionIdentity(clientId, family) {
  if (typeof clientId !== "string" || !clientId.trim() ||
      typeof family !== "string" || !family.trim()) return null;
  return createHash("sha256")
    .update("agent-mcp-lease-session\0" + clientId + "\0" + family)
    .digest("hex").slice(0, 24);
}

export function requireLeaseSession(task, session, { allowLegacyBind = false } = {}) {
  const bound = task?.lease?.session ?? null;
  if (!bound) {
    if (allowLegacyBind && session) return session;
    return null;
  }
  if (!session || session !== bound)
    throw Error("Lease session mismatch; the current lease belongs to a different OAuth session");
  return bound;
}

export function newLease(now, ttl, generation = randomUUID(), session = null) {
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(ttl) || ttl <= 0 ||
      !Number.isSafeInteger(now + ttl)) throw Error("Invalid lease clock or duration");
  if (session !== null && !/^[a-f0-9]{24}$/.test(session)) throw Error("Invalid lease session");
  return {generation, ...(session ? {session} : {}), heartbeatAt:now, expiresAt:now + ttl};
}

export function leaseState(task, now) {
  if (!task.owner || ["open","done","cancelled"].includes(task.state)) return null;
  const lease=task.lease;
  if (!lease) return "legacy";
  if (!lease.generation || !Number.isSafeInteger(lease.heartbeatAt) ||
      !Number.isSafeInteger(lease.expiresAt) || !Number.isSafeInteger(now) ||
      now < lease.heartbeatAt) return "unknown";
  return now >= lease.expiresAt ? "expired" : "active";
}

export function requireActive(task, now) {
  const state=leaseState(task,now);
  if (state!=="active") throw Error("Lease inactive; verify before recovery");
  if (task.state==="interrupted") throw Error("Interrupted executor requires verified recovery");
}
