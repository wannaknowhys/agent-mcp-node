import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function decodeJwtPayload(token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Derive a verifiable, non-secret CLI account identifier from the local Codex auth file.
 * Returns null whenever no verifiable account identity is present (never fabricates a fixed string).
 */
export function detectCodexAccountKey({ codexHome = process.env.CODEX_HOME, fsImpl = fs } = {}) {
  const homeDir = codexHome && codexHome.trim()
    ? codexHome.trim()
    : path.join(os.homedir(), ".codex");
  const authPath = path.join(homeDir, "auth.json");
  try {
    if (!fsImpl.existsSync(authPath)) return null;
    const raw = fsImpl.readFileSync(authPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;

    const tokens = parsed.tokens && typeof parsed.tokens === "object" ? parsed.tokens : parsed;
    const idClaims = decodeJwtPayload(tokens.id_token);
    const accessClaims = decodeJwtPayload(tokens.access_token);
    const authClaims =
      idClaims?.["https://api.openai.com/auth"] ??
      accessClaims?.["https://api.openai.com/auth"] ??
      {};

    const accountId =
      tokens.account_id ??
      parsed.account_id ??
      authClaims.chatgpt_account_id ??
      authClaims.organization_id ??
      null;
    const subject =
      idClaims?.sub ??
      accessClaims?.sub ??
      idClaims?.email ??
      parsed.email ??
      null;

    if (!accountId && !subject) return null;
    const material = `codex-account:${String(accountId ?? "")}:${String(subject ?? "")}`;
    const digest = createHash("sha256").update(material).digest("hex").slice(0, 24);
    return `codex_acct_${digest}`;
  } catch {
    return null;
  }
}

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
