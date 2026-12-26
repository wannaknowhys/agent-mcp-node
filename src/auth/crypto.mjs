import crypto from "node:crypto";

/**
 * Constant-time string comparison via UTF-8 buffers.
 * Returns false immediately if lengths differ (still avoids leaking prefix bytes).
 */
export function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Generate a URL-safe high-entropy random token.
 */
export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString("base64url");
}

/**
 * Verify PKCE S256 code_verifier against stored code_challenge.
 */
export function verifyPkceS256(codeVerifier, codeChallenge) {
  if (typeof codeVerifier !== "string" || typeof codeChallenge !== "string") {
    return false;
  }
  if (codeVerifier.length < 43 || codeVerifier.length > 128) {
    return false;
  }
  // RFC 7636 §4.1 unreserved character set: ALPHA / DIGIT / "-" / "." / "_" / "~"
  if (!/^[A-Za-z0-9._~-]+$/.test(codeVerifier)) {
    return false;
  }
  const computed = crypto
    .createHash("sha256")
    .update(codeVerifier, "ascii")
    .digest("base64url");
  return constantTimeEqual(computed, codeChallenge);
}
