import { createRemoteJWKSet, jwtVerify } from 'jose';
import { db } from './db.js';

const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'tv-easy-control';
const FIREBASE_JWKS = createRemoteJWKSet(
  new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com')
);

/**
 * Verifies a Firebase ID token against Google's public JWKS and returns
 * normalized user info.
 */
export async function verifyFirebaseToken(idToken) {
  if (!idToken) {
    throw new Error('Missing Firebase ID token');
  }

  // Optional local dev/test bypass only when explicitly enabled
  if (process.env.ALLOW_DEV_AUTH === 'true' && idToken.startsWith('dev:')) {
    const [, uid = 'dev-user', email = 'dev@example.com', name = 'Dev User'] = idToken.split(':');
    return { uid, email: email.toLowerCase(), name, picture: '', emailVerified: true };
  }

  const { payload } = await jwtVerify(idToken, FIREBASE_JWKS, {
    issuer: `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`,
    audience: FIREBASE_PROJECT_ID,
    clockTolerance: 120
  });

  if (!payload.sub) {
    throw new Error('Token missing subject');
  }

  const email = String(payload.email || `${payload.sub}@firebase.local`).toLowerCase();
  const name = String(payload.name || email.split('@')[0] || 'Parent');
  const picture = String(payload.picture || '');
  const emailVerified = Boolean(payload.email_verified);

  return { uid: payload.sub, email, name, picture, emailVerified };
}

export function upsertUserAndAcceptEmailInvites(user) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO users (uid, email, name, picture, created_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(uid) DO UPDATE SET
      email = excluded.email,
      name = excluded.name,
      picture = excluded.picture
  `).run(user.uid, user.email, user.name, user.picture, now);

  // Only auto-join email invites if the provider verified ownership of the email
  if (!user.emailVerified) return;

  const emailInvites = db.prepare(`
    SELECT token, household_id FROM household_invites
    WHERE LOWER(invited_email) = LOWER(?) AND expires_at > ?
  `).all(user.email, now);

  for (const inv of emailInvites) {
    db.prepare(`
      INSERT OR IGNORE INTO household_members (household_id, uid, email, role, joined_at)
      VALUES (?, ?, ?, 'member', ?)
    `).run(inv.household_id, user.uid, user.email, now);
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
    upsertUserAndAcceptEmailInvites(user);
    req.user = user;
    next();
  } catch (err) {
    console.warn('[auth] Token verify failed:', err?.code || '', err?.message || err);
    return res.status(401).json({ error: 'Invalid or expired Firebase token' });
  }
}
