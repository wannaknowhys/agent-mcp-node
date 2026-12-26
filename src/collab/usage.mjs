// The producer must supply a fresh, authoritative quota observation from the
// bound CLI session. An early or expired reset alone cannot confirm availability.
export function quotaStatus(observation, accountKey, now = Date.now()) {
  if (typeof accountKey !== "string" || !accountKey ||
      observation?.source !== "quota" || observation.accountKey !== accountKey ||
      !Number.isSafeInteger(observation.observedAt) || observation.observedAt < 0 ||
      observation.observedAt > now || now - observation.observedAt > 60000 ||
      !["available", "exhausted"].includes(observation.status)) {
    return {status: "unknown"};
  }
  if (observation.status === "exhausted" && Number.isSafeInteger(observation.resetAt)) {
    if (observation.resetAt <= observation.observedAt) return {status: "unknown"};
    return observation.resetAt > now
      ? {status: "exhausted", resetAt: observation.resetAt}
      : {status: "unknown"};
  }
  return {status: observation.status};
}
