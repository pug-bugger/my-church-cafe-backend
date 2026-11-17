/**
 * Sign in with Apple: identity-token verification and the account link table.
 *
 * Like Google, clients never send us an Apple user id or email directly — they
 * send the identity token Apple issued them, and we check its signature
 * against Apple's published keys, its issuer, audience (our bundle id) and
 * expiry here. Everything downstream trusts only the verified payload.
 *
 * Apple's keys come from https://appleid.apple.com/auth/keys as JWKs; Node
 * turns those into public keys itself, so no Apple SDK is needed.
 */
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { apple } = require("../config/env");
const { hasColumn } = require("../utils/columns");

const APPLE_ISSUER = "https://appleid.apple.com";
const APPLE_KEYS_URL = "https://appleid.apple.com/auth/keys";
const KEYS_TTL_MS = 60 * 60 * 1000;

let cachedKeys = null; // { at, byKid: Map<kid, KeyObject> }

async function fetchAppleKeys() {
  const res = await fetch(APPLE_KEYS_URL, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`Apple keys request failed (${res.status})`);
  const { keys } = await res.json();
  const byKid = new Map();
  for (const jwk of Array.isArray(keys) ? keys : []) {
    if (jwk && jwk.kid) {
      byKid.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: "jwk" }));
    }
  }
  cachedKeys = { at: Date.now(), byKid };
  return byKid;
}

/** Apple's public key for `kid`, refetching once if it isn't cached (Apple rotates them). */
async function appleKey(kid) {
  const fresh = cachedKeys && Date.now() - cachedKeys.at < KEYS_TTL_MS;
  if (fresh && cachedKeys.byKid.has(kid)) return cachedKeys.byKid.get(kid);
  const byKid = await fetchAppleKeys();
  return byKid.get(kid) ?? null;
}

function appleSignInConfigured() {
  return apple.clientIds.length > 0;
}

/** Has `migration_apple_accounts` run? */
function appleAccountsEnabled(pool) {
  return hasColumn(pool, "user_apple_accounts", "apple_sub");
}

const unverified = () =>
  Object.assign(new Error("Apple sign-in could not be verified"), { status: 401 });

/**
 * Verify an Apple identity token. Resolves `{ sub, email, emailVerified }`, or
 * throws a 401 error for anything that doesn't check out.
 *
 * Apple sends the person's name only to the app, and only on the first
 * sign-in, so it is never in the token — the route takes it from the body.
 */
async function verifyAppleIdentityToken(identityToken) {
  if (typeof identityToken !== "string" || !identityToken) {
    throw Object.assign(new Error("identityToken required"), { status: 400 });
  }
  const decoded = jwt.decode(identityToken, { complete: true });
  const kid = decoded?.header?.kid;
  if (!kid) throw unverified();

  let key;
  try {
    key = await appleKey(kid);
  } catch (_err) {
    throw Object.assign(new Error("Apple sign-in is unreachable. Try again."), {
      status: 502,
    });
  }
  if (!key) throw unverified();

  let payload;
  try {
    payload = jwt.verify(identityToken, key, {
      algorithms: ["RS256"],
      issuer: APPLE_ISSUER,
      audience: apple.clientIds,
    });
  } catch (_err) {
    throw unverified();
  }
  if (!payload || !payload.sub) throw unverified();
  return {
    sub: String(payload.sub),
    email: payload.email ? String(payload.email).toLowerCase() : null,
    // Apple has sent this as a boolean and as the string "true".
    emailVerified: payload.email_verified === true || payload.email_verified === "true",
  };
}

/** The link row for an Apple subject, or null. */
async function findLinkBySub(pool, sub) {
  const [rows] = await pool.query(
    "SELECT user_id, apple_sub, email FROM user_apple_accounts WHERE apple_sub = ? LIMIT 1",
    [sub],
  );
  return rows[0] ?? null;
}

/** The link row for an app account, or null. */
async function findLinkByUser(pool, userId) {
  const [rows] = await pool.query(
    "SELECT user_id, apple_sub, email, linked_at FROM user_apple_accounts WHERE user_id = ? LIMIT 1",
    [userId],
  );
  return rows[0] ?? null;
}

async function insertLink(pool, userId, appleProfile) {
  await pool.query(
    "INSERT INTO user_apple_accounts (user_id, apple_sub, email) VALUES (?, ?, ?)",
    [userId, appleProfile.sub, appleProfile.email],
  );
}

module.exports = {
  appleSignInConfigured,
  appleAccountsEnabled,
  verifyAppleIdentityToken,
  findLinkBySub,
  findLinkByUser,
  insertLink,
};
