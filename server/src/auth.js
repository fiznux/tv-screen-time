import crypto from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, decodeProtectedHeader, decodeJwt } from 'jose';
import { db } from './db.js';

const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'tv-easy-control';
const FIREBASE_JWKS_URL = new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com');
const FIREBASE_X509_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

const FIREBASE_JWKS = createRemoteJWKSet(FIREBASE_JWKS_URL, {
  timeoutDuration: 10000
});

let cachedX509 = { certs: null, expiresAt: 0 };

async function verifyWithX509Fallback(idToken) {
  const header = decodeProtectedHeader(idToken);
  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Invalid token header');
  }

  const now = Date.now();
  if (!cachedX509.certs || now >= cachedX509.expiresAt) {
    const res = await fetch(FIREBASE_X509_URL);
    if (!res.ok) throw new Error(`X509 fetch failed (${res.status})`);
    cachedX509 = {
      certs: await res.json(),
      expiresAt: now + 3600_000
    };
  }

  const pem = cachedX509.certs[header.kid];
  if (!pem) throw new Error('Unknown signing key id');

  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('Malformed JWT');
  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`);
  const signature = Buffer.from(parts[2], 'base64url');
  const ok = crypto.verify('RSA-SHA256', signingInput, pem, signature);
  if (!ok) throw new Error('Invalid JWT signature');

  const payload = decodeJwt(idToken);
  const nowSec = Math.floor(now / 1000);
  if (payload.iss !== `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`) {
    throw new Error(`Invalid issuer: ${payload.iss}`);
  }
  if (payload.aud !== FIREBASE_PROJECT_ID) {
    throw new Error(`Invalid audience: ${payload.aud}`);
  }
  if (!payload.exp || payload.exp + 300 < nowSec) {
    throw new Error('Token expired');
  }
  if (!payload.sub) {
    throw new Error('Token missing subject');
  }
  return payload;
}

/**
 * Verifies a Firebase ID token against Google's public JWKS (with X.509 fallback)
 * and returns normalized user info.
 */
export async function verifyFirebaseToken(idToken) {
  if (!idToken) {
    throw new Error('Missing Firebase ID token');
  }

  // Optional local dev/test bypass only when explicitly enabled outside production
  if (process.env.NODE_ENV !== 'production' && process.env.ALLOW_DEV_AUTH === 'true' && idToken.startsWith('dev:')) {
    const [, uid = 'dev-user', email = 'dev@example.com', name = 'Dev User'] = idToken.split(':');
    return { uid, email: email.toLowerCase(), name, picture: '', emailVerified: true, iatMs: Date.now() };
  }

  let payload;
  try {
    const verified = await jwtVerify(idToken, FIREBASE_JWKS, {
      issuer: `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`,
      audience: FIREBASE_PROJECT_ID,
      clockTolerance: 300
    });
    payload = verified.payload;
  } catch (err) {
    // Only fall back to X.509 cert fetch on network/JWKS availability errors, not invalid/expired JWTs
    const code = String(err?.code || '');
    if (code.startsWith('ERR_JWT_') || code.startsWith('ERR_JWS_')) throw err;
    payload = await verifyWithX509Fallback(idToken);
  }

  if (!payload?.sub) {
    throw new Error('Token missing subject');
  }

  const email = String(payload.email || `${payload.sub}@firebase.local`).toLowerCase();
  const name = String(payload.name || email.split('@')[0] || 'Parent');
  const picture = String(payload.picture || '');
  const emailVerified = Boolean(payload.email_verified);
  const iatMs = Number(payload.iat || 0) * 1000;

  return { uid: payload.sub, email, name, picture, emailVerified, iatMs };
}

export async function upsertUserAndAcceptEmailInvites(user) {
  const now = Date.now();
  const existing = await db.get('SELECT last_seen_at, is_disabled, tokens_valid_after FROM users WHERE uid = $1', [user.uid]);
  if (existing?.is_disabled) {
    throw new Error('Account disabled by administrator');
  }
  if (existing?.tokens_valid_after && user.iatMs > 0 && user.iatMs < existing.tokens_valid_after) {
    throw new Error('Session revoked — please sign in again');
  }

  const isNewSession = !existing || !existing.last_seen_at || (now - existing.last_seen_at) > 30 * 60_000;
  await db.run(
    `INSERT INTO users (uid, email, name, picture, created_at, last_login_at, last_seen_at, login_count)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 1)
     ON CONFLICT(uid) DO UPDATE SET
       email = EXCLUDED.email,
       name = EXCLUDED.name,
       picture = EXCLUDED.picture,
       last_seen_at = EXCLUDED.last_seen_at,
       last_login_at = CASE WHEN $8 = 1 THEN EXCLUDED.last_login_at ELSE users.last_login_at END,
       login_count = CASE WHEN $9 = 1 THEN users.login_count + 1 ELSE users.login_count END`,
    [user.uid, user.email, user.name, user.picture, now, now, now, isNewSession ? 1 : 0, isNewSession ? 1 : 0]
  );

  // Only auto-join email invites if the provider verified ownership of the email
  if (!user.emailVerified) return;

  const emailInvites = await db.all(
    `SELECT token, household_id FROM household_invites
     WHERE LOWER(invited_email) = LOWER($1) AND expires_at > $2`,
    [user.email, now]
  );

  for (const inv of emailInvites) {
    await db.run(
      `INSERT INTO household_members (household_id, uid, email, role, joined_at)
       VALUES ($1, $2, $3, 'member', $4)
       ON CONFLICT DO NOTHING`,
      [inv.household_id, user.uid, user.email, now]
    );
  }
}

export async function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const user = await verifyFirebaseToken(token);
    await upsertUserAndAcceptEmailInvites(user);
    req.user = user;
    next();
  } catch (err) {
    const detail = err?.code || err?.message || 'Verification failed';
    console.warn('[auth] Token verify failed:', detail);
    return res.status(401).json({ error: `Auth failed: ${detail}` });
  }
}
