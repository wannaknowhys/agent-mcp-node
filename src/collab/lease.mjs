import { randomUUID } from "node:crypto";

export const DEFAULT_LEASE_MS = 10 * 60_000;

export function requireActor(who) {
  if (typeof who !== "string" || !/^[a-f0-9]{24}$/.test(who))
    throw Error("OAuth actor required");
}

export function newLease(now, ttl, generation = randomUUID()) {
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(ttl) || ttl <= 0 ||
      !Number.isSafeInteger(now + ttl)) throw Error("Invalid lease clock or duration");
  return {generation, heartbeatAt:now, expiresAt:now + ttl};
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
