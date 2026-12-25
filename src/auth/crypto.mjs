// Native cryptographic primitives for password hashing, token digests, and PKCE.
// Uses only Node.js built-in node:crypto (zero third-party dependencies).

import crypto from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(crypto.scrypt);

const SCRYPT_DEFAULTS = Object.freeze({
  N: 16384,
  r: 8,
  p: 1,
  keylen: 64,
  saltBytes: 16,
  maxmem: 64 * 1024 * 1024,
});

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
 * Hash a plaintext password with a fresh random salt using scrypt.
 * Encoded format: scrypt$N=<N>,r=<r>,p=<p>$<salt_b64>$<dk_b64>
 */
export async function hashPasswordScrypt(password, opts = {}) {
  if (typeof password !== "string" || password.length === 0) {
    throw new Error("Password must be a non-empty string.");
  }
  const N = opts.N ?? SCRYPT_DEFAULTS.N;
  const r = opts.r ?? SCRYPT_DEFAULTS.r;
  const p = opts.p ?? SCRYPT_DEFAULTS.p;
  const keylen = opts.keylen ?? SCRYPT_DEFAULTS.keylen;
  const salt = crypto.randomBytes(opts.saltBytes ?? SCRYPT_DEFAULTS.saltBytes);

  const dk = await scryptAsync(password, salt, keylen, {
    N,
    r,
    p,
    maxmem: SCRYPT_DEFAULTS.maxmem,
  });

  return `scrypt$N=${N},r=${r},p=${p}$${salt.toString("base64")}$${Buffer.from(dk).toString("base64")}`;
}

/**
 * Verify a plaintext password against an encoded scrypt hash string.
 */
export async function verifyPasswordScrypt(password, encoded) {
  if (typeof password !== "string" || typeof encoded !== "string") return false;
  const parts = encoded.split("$");
  if (parts.length !== 4 || parts[0] !== "scrypt") return false;

  const paramMap = new Map();
  for (const pair of parts[1].split(",")) {
    const [k, v] = pair.split("=");
    if (!k || !v) return false;
    const num = Number(v);
    if (!Number.isInteger(num) || num <= 0) return false;
    paramMap.set(k, num);
  }
  const N = paramMap.get("N");
  const r = paramMap.get("r");
  const p = paramMap.get("p");
  if (!N || !r || !p) return false;

  let salt;
  let expected;
  try {
    salt = Buffer.from(parts[2], "base64");
    expected = Buffer.from(parts[3], "base64");
  } catch {
    return false;
  }
  if (salt.length < 8 || expected.length < 16) return false;

  const actual = await scryptAsync(password, salt, expected.length, {
    N,
    r,
    p,
    maxmem: Math.max(SCRYPT_DEFAULTS.maxmem, 128 * N * r * 2),
  });
  return crypto.timingSafeEqual(Buffer.from(actual), expected);
}

/**
 * Compute prefixed SHA-256 digest for high-entropy bearer/OAuth tokens.
 */
export function hashTokenSha256(token) {
  if (typeof token !== "string" || token.length === 0) {
    throw new Error("Token must be a non-empty string.");
  }
  const hex = crypto.createHash("sha256").update(token, "utf8").digest("hex");
  return `sha256$${hex}`;
}

/**
 * Generate a URL-safe high-entropy random token.
 */
export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString("base64url");
}

const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

/**
 * Verify PKCE S256 code_verifier against stored code_challenge.
 */
export function verifyPkceS256(codeVerifier, codeChallenge) {
  if (typeof codeVerifier !== "string" || typeof codeChallenge !== "string") {
    return false;
  }
  if (!PKCE_VERIFIER_RE.test(codeVerifier)) {
    return false;
  }
  const computed = crypto
    .createHash("sha256")
    .update(codeVerifier, "ascii")
    .digest("base64url");
  return constantTimeEqual(computed, codeChallenge);
}
