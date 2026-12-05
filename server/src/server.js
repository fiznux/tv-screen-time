import express from 'express';
import cors from 'cors';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import nodemailer from 'nodemailer';
import {
  db,
  initDb,
  runInTransaction,
  generateId,
  generateRandomPin,
  getSetting,
  setSetting,
  recordAdminAudit,
  generateDeviceToken,
  generateInviteToken,
  generateSixDigitCode,
  slugify
} from './db.js';
import {
  initRedis,
  onRedisEvent,
  publishEvent,
  checkRateLimit,
  createWsTicket,
  consumeWsTicket,
  setPendingScreenshot,
  getPendingScreenshot,
  deletePendingScreenshot,
  setEphemeralScreenshot,
  consumeEphemeralScreenshot,
  setPendingTimeRequest,
  getPendingTimeRequest,
  getPendingTimeRequestByToken,
  deletePendingTimeRequest,
  closeRedis
} from './redis.js';
import { requireAuth, verifyFirebaseToken, upsertUserAndAcceptEmailInvites } from './auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const PORT = Number(process.env.PORT || 8080);
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || 'https://tv.playz.id').replace(/\/+$/, '');

const app = express();
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' https://www.gstatic.com https://apis.google.com https://cdn.jsdelivr.net https://www.googletagmanager.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:; connect-src 'self' wss: https://*.googleapis.com https://*.firebaseio.com https://*.google-analytics.com https://*.analytics.google.com https://auth-tv.playz.id https://tv-easy-control.firebaseapp.com; frame-src 'self' https://accounts.google.com https://auth-tv.playz.id https://tv-easy-control.firebaseapp.com; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
  );
  next();
});
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || origin === PUBLIC_BASE_URL || origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:')) {
      return cb(null, true);
    }
    return cb(null, false);
  }
}));
app.use((req, res, next) => {
  if (req.path === '/api/tv/screenshot') {
    return express.json({ limit: '2mb' })(req, res, next);
  }
  return express.json({ limit: '256kb' })(req, res, next);
});

function getClientIp(req) {
  return String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim() || 'unknown';
}

// Live WebSocket connection registries (local to this instance; cross-instance synced via Redis Pub/Sub)
// tvConnections: Map<tvId, Set<WebSocket>>
// clientConnections: Map<householdId, Set<WebSocket>>
// lastSeenWriteAt: Map<tvId, number> (debounces last_seen_at writes to max once per 60s)
const tvConnections = new Map();
const clientConnections = new Map();
const lastSeenWriteAt = new Map();
const EPHEMERAL_SCREENSHOT_TTL_SEC = 30;
const LAST_SEEN_DEBOUNCE_MS = 60_000;

await initDb();
await initRedis();

onRedisEvent((msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'tv_state') {
    const tvSockets = tvConnections.get(msg.tvId);
    if (tvSockets) {
      for (const ws of tvSockets) sendJson(ws, { type: 'state', ...msg.state });
    }
    const hSockets = clientConnections.get(msg.householdId);
    if (hSockets) {
      for (const ws of hSockets) sendJson(ws, { type: 'tv_update', tv: msg.state });
    }
  } else if (msg.type === 'household_refresh') {
    const hSockets = clientConnections.get(msg.householdId);
    if (hSockets) {
      for (const ws of hSockets) sendJson(ws, { type: 'tv_list', tvs: msg.tvs });
    }
  } else if (msg.type === 'take_screenshot') {
    const tvSockets = tvConnections.get(msg.tvId);
    if (tvSockets) {
      for (const ws of tvSockets) sendJson(ws, { type: 'take_screenshot', requestId: msg.requestId });
    }
  } else if (msg.type === 'unpaired') {
    const tvSockets = tvConnections.get(msg.tvId);
    if (tvSockets) {
      for (const ws of tvSockets) {
        sendJson(ws, { type: 'unpaired' });
        ws.close();
      }
      tvConnections.delete(msg.tvId);
    }
  } else if (msg.type === 'tv_screenshot') {
    const hSockets = clientConnections.get(msg.householdId);
    if (hSockets) {
      for (const ws of hSockets) {
        sendJson(ws, {
          type: 'tv_screenshot',
          tvId: msg.tvId,
          imageDataUrl: msg.imageDataUrl,
          capturedAt: msg.capturedAt,
          error: msg.error
        });
      }
    }
  }
});

function parseJsonSafe(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

async function computeLiveTvState(row, now = Date.now()) {
  let remainingSeconds = Number(row.remaining_seconds || 0);
  let isLocked = Boolean(row.is_locked);
  const isPaused = Boolean(row.is_paused);

  if (!isLocked && !isPaused && row.timer_ends_at) {
    remainingSeconds = Math.max(0, Math.ceil((row.timer_ends_at - now) / 1000));
    if (remainingSeconds <= 0) {
      isLocked = true;
      remainingSeconds = 0;
    }
  }

  const hh = await db.prepare('SELECT parent_pin FROM households WHERE id = ?').get(row.household_id);
  const todayDate = formatUsageDate(now, row.tz_offset_minutes);
  const usageRow = await db.prepare(
    'SELECT COALESCE(SUM(seconds_used), 0) AS total_seconds FROM device_app_usage WHERE tv_id = ? AND usage_date = ?'
  ).get(row.id, todayDate);
  const todayUsageSeconds = Number(usageRow?.total_seconds || 0);
  const rawReq = await getPendingTimeRequest(row.id);
  const pendingTimeRequest = rawReq && rawReq.expiresAt > now
    ? { requestedMinutes: rawReq.requestedMinutes, requestedAt: rawReq.requestedAt }
    : null;
  if (rawReq && rawReq.expiresAt <= now) {
    await deletePendingTimeRequest(row.id);
  }

  return {
    id: row.id,
    householdId: row.household_id,
    name: row.name,
    deviceType: row.device_type || 'tv',
    isOnline: Boolean(row.is_online) || (tvConnections.get(row.id)?.size || 0) > 0,
    isAwake: Boolean(row.is_awake),
    isLocked,
    isPaused,
    isMuted: Boolean(row.is_muted),
    remainingSeconds,
    timerEndsAt: row.timer_ends_at || null,
    lastSeenAt: row.last_seen_at || null,
    appVersion: row.app_version || null,
    enforcementMode: row.enforcement_mode || 'overlay',
    lastScreenshotAt: row.last_screenshot_at || null,
    dailyLimitMinutes: row.daily_limit_minutes || null,
    weekendLimitMinutes: row.weekend_limit_minutes || null,
    pendingTimeRequest,
    dailyResetHour: row.daily_reset_hour ?? 6,
    tzOffsetMinutes: row.tz_offset_minutes ?? 420,
    bedtimeEnabled: Boolean(row.bedtime_enabled),
    bedtimeStartHour: row.bedtime_start_hour ?? 21,
    bedtimeEndHour: row.bedtime_end_hour ?? 6,
    isBedtimeLocked: Boolean(row.bedtime_active),
    blockedApps: parseJsonSafe(row.blocked_apps_json, []),
    appLimits: parseJsonSafe(row.app_limits_json, {}),
    guardSettingsApps: Boolean(row.guard_settings_apps),
    todayUsageSeconds,
    parentPin: hh?.parent_pin || '',
    serverTime: now
  };
}

function getLocalScheduleKey(nowMs, tzOffsetMinutes = 420, resetHour = 6) {
  const localMs = nowMs + Number(tzOffsetMinutes || 0) * 60_000;
  const d = new Date(localMs);
  if (d.getUTCHours() < Number(resetHour || 0)) {
    d.setUTCDate(d.getUTCDate() - 1);
  }
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function isWeekendLocal(nowMs, tzOffsetMinutes = 420) {
  const localMs = nowMs + Number(tzOffsetMinutes || 0) * 60_000;
  const day = new Date(localMs).getUTCDay();
  return day === 0 || day === 6;
}

function getDailyAllowanceForNow(row, nowMs = Date.now()) {
  if (isWeekendLocal(nowMs, row.tz_offset_minutes) && Number(row.weekend_limit_minutes) > 0) {
    return Number(row.weekend_limit_minutes);
  }
  return row.daily_limit_minutes ? Number(row.daily_limit_minutes) : null;
}

function isBedtimeNow(nowMs, tzOffsetMinutes = 420, startHour = 21, endHour = 6) {
  const start = Number(startHour);
  const end = Number(endHour);
  if (start === end) return false;
  const localMs = nowMs + Number(tzOffsetMinutes || 0) * 60_000;
  const hour = new Date(localMs).getUTCHours();
  if (start < end) {
    return hour >= start && hour < end;
  }
  return hour >= start || hour < end;
}

function isTvActiveNow(row) {
  return (Boolean(row.is_online) || (tvConnections.get(row.id)?.size || 0) > 0) && Boolean(row.is_awake);
}

async function applyDailyResets(now = Date.now()) {
  const scheduled = await db.prepare(`
    SELECT id, daily_limit_minutes, weekend_limit_minutes, daily_reset_hour, tz_offset_minutes,
           last_daily_reset_key, bedtime_enabled, bedtime_start_hour, bedtime_end_hour, is_online, is_awake
    FROM tvs
    WHERE daily_limit_minutes IS NOT NULL AND daily_limit_minutes > 0
  `).all();

  for (const row of scheduled) {
    const key = getLocalScheduleKey(now, row.tz_offset_minutes, row.daily_reset_hour);
    if (row.last_daily_reset_key !== key) {
      const allowanceMins = getDailyAllowanceForNow(row, now);
      const secs = Math.round(allowanceMins * 60);
      const inBedtime = Boolean(row.bedtime_enabled) && isBedtimeNow(now, row.tz_offset_minutes, row.bedtime_start_hour, row.bedtime_end_hour);
      if (inBedtime) {
        const bedtimeKey = getLocalScheduleKey(now, row.tz_offset_minutes, row.bedtime_end_hour);
        await db.prepare(`
          UPDATE tvs
          SET is_locked = 1,
              is_paused = 0,
              auto_paused = 1,
              bedtime_active = 1,
              last_bedtime_key = ?,
              remaining_seconds = ?,
              timer_ends_at = NULL,
              last_daily_reset_key = ?
          WHERE id = ?
        `).run(bedtimeKey, secs, key, row.id);
      } else {
        const isActive = isTvActiveNow(row);
        await db.prepare(`
          UPDATE tvs
          SET is_locked = 0,
              is_paused = 0,
              auto_paused = ?,
              bedtime_active = 0,
              remaining_seconds = ?,
              timer_ends_at = ?,
              last_daily_reset_key = ?
          WHERE id = ?
        `).run(isActive ? 0 : 1, secs, isActive ? now + secs * 1000 : null, key, row.id);
      }
      await broadcastTvState(row.id);
    }
  }
}

async function applyBedtimeChecks(now = Date.now()) {
  const rows = await db.prepare(`
    SELECT * FROM tvs WHERE bedtime_enabled = 1
  `).all();

  for (const row of rows) {
    const inBedtime = isBedtimeNow(now, row.tz_offset_minutes, row.bedtime_start_hour, row.bedtime_end_hour);
    const bedtimeKey = getLocalScheduleKey(now, row.tz_offset_minutes, row.bedtime_end_hour);

    if (inBedtime && !row.bedtime_active && row.last_bedtime_key !== bedtimeKey) {
      const live = await computeLiveTvState(row, now);
      await db.prepare(`
        UPDATE tvs
        SET is_locked = 1,
            is_paused = 0,
            auto_paused = ?,
            bedtime_active = 1,
            last_bedtime_key = ?,
            remaining_seconds = ?,
            timer_ends_at = NULL
        WHERE id = ?
      `).run(live.remainingSeconds > 0 ? 1 : 0, bedtimeKey, live.remainingSeconds, row.id);
      await logDeviceAction({
        tvId: row.id,
        householdId: row.household_id,
        actorName: 'Schedule',
        action: 'bedtime_lock',
        detail: 'locked for bedtime',
        now
      });
      await broadcastTvState(row.id);
    } else if (!inBedtime && row.bedtime_active) {
      const isActive = isTvActiveNow(row);
      const secs = Number(row.remaining_seconds || 0);
      await db.prepare(`
        UPDATE tvs
        SET is_locked = 0,
            is_paused = 0,
            bedtime_active = 0,
            auto_paused = ?,
            timer_ends_at = ?
        WHERE id = ?
      `).run(secs > 0 && !isActive ? 1 : 0, secs > 0 && isActive ? now + secs * 1000 : null, row.id);
      await logDeviceAction({
        tvId: row.id,
        householdId: row.household_id,
        actorName: 'Schedule',
        action: 'bedtime_unlock',
        detail: 'unlocked after bedtime',
        now
      });
      await broadcastTvState(row.id);
    }
  }
}

function sendJson(ws, payload) {
  if (ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

async function broadcastTvState(tvId) {
  const row = await db.prepare('SELECT * FROM tvs WHERE id = ?').get(tvId);
  if (!row) return;
  const state = await computeLiveTvState(row);
  await publishEvent({ type: 'tv_state', tvId, householdId: row.household_id, state });
}

async function broadcastHouseholdRefresh(householdId) {
  const tvs = await Promise.all((await db.prepare('SELECT * FROM tvs WHERE household_id = ? ORDER BY created_at ASC').all(householdId)).map((r) => computeLiveTvState(r)));
  await publishEvent({ type: 'household_refresh', householdId, tvs });
}

async function getUserHouseholdBySlug(slug, uid) {
  return await db.prepare(`
    SELECT h.*, hm.role
    FROM households h
    JOIN household_members hm ON hm.household_id = h.id
    WHERE h.slug = ? AND hm.uid = ?
  `).get(slug, uid);
}

async function getTvForUser(tvId, uid) {
  return await db.prepare(`
    SELECT t.*, h.plan AS household_plan
    FROM tvs t
    JOIN household_members hm ON hm.household_id = t.household_id
    JOIN households h ON h.id = t.household_id
    WHERE t.id = ? AND hm.uid = ?
  `).get(tvId, uid);
}

function isLifetimePlan(plan) {
  return plan === 'lifetime' || plan === 'pro';
}

function sendUpgradeRequired(res, message) {
  return res.status(403).json({
    error: message,
    code: 'PLAN_UPGRADE_REQUIRED'
  });
}

const ADMIN_EMAIL = String(process.env.ADMIN_EMAIL || 'hafid.setiawan@gmail.com').toLowerCase();

function isAdminUser(user) {
  return Boolean(user && user.emailVerified && String(user.email || '').toLowerCase() === ADMIN_EMAIL);
}

async function requireAdmin(req, res, next) {
  if (!isAdminUser(req.user)) {
    await recordAdminAudit({
      adminEmail: req.user?.email || 'anonymous',
      action: 'unauthorized_admin_attempt',
      target: req.path,
      ip: getClientIp(req)
    });
    return res.status(403).json({ error: 'Admin access restricted' });
  }
  next();
}

// ── Healthcheck & Public Config ──
app.get('/health', async (_req, res) => {
  res.json({ ok: true, service: 'tv-screen-time', time: Date.now() });
});

app.get('/api/config/public', async (_req, res) => {
  res.json({
    lifetimePriceIdr: Number(await getSetting('lifetime_price_idr', '199000')) || 199000,
    lifetimePriceUsd: await getSetting('lifetime_price_usd', '19.99'),
    maintenanceMode: await getSetting('maintenance_mode', 'false') === 'true'
  });
});

// ── Current user & households ──
app.get('/api/me', requireAuth, async (req, res) => {
  const households = await db.prepare(`
    SELECT h.id, h.slug, h.name, h.owner_uid, h.plan, h.plan_expires_at, hm.role,
           (SELECT COUNT(*) FROM tvs t WHERE t.household_id = h.id) AS tv_count,
           (SELECT COUNT(*) FROM household_members m WHERE m.household_id = h.id) AS member_count
    FROM households h
    JOIN household_members hm ON hm.household_id = h.id
    WHERE hm.uid = ?
    ORDER BY h.created_at ASC
  `).all(req.user.uid);

  res.json({
    user: req.user,
    isAdmin: isAdminUser(req.user),
    households
  });
});

// ── Self-service account & personal data deletion ──
app.delete('/api/me', requireAuth, async (req, res) => {
  let deletedHouseholds = 0;
  let transferredHouseholds = 0;
  const deletedTvIds = [];

  await runInTransaction(async (tx) => {
    await db.prepare('DELETE FROM household_members WHERE uid = ?').run(req.user.uid);
    await db.prepare('DELETE FROM household_invites WHERE LOWER(invited_email) = LOWER(?)').run(req.user.email || '');

    const owned = await db.prepare('SELECT id FROM households WHERE owner_uid = ?').all(req.user.uid);
    for (const hh of owned) {
      const nextOwner = await db.prepare(`
        SELECT uid FROM household_members WHERE household_id = ? ORDER BY joined_at ASC LIMIT 1
      `).get(hh.id);

      if (nextOwner) {
        await db.prepare('UPDATE households SET owner_uid = ? WHERE id = ?').run(nextOwner.uid, hh.id);
        await db.prepare("UPDATE household_members SET role = 'owner' WHERE household_id = ? AND uid = ?")
          .run(hh.id, nextOwner.uid);
        transferredHouseholds += 1;
      } else {
        const hhTvs = await db.prepare('SELECT id FROM tvs WHERE household_id = ?').all(hh.id);
        for (const t of hhTvs) deletedTvIds.push(t.id);
        try { await db.prepare('DELETE FROM billing_orders WHERE household_id = ?').run(hh.id); } catch {}
        await db.prepare('DELETE FROM households WHERE id = ?').run(hh.id);
        deletedHouseholds += 1;
      }
    }

    await db.prepare('DELETE FROM users WHERE uid = ?').run(req.user.uid);
  });

  for (const tvId of deletedTvIds) {
    await deletePendingScreenshot(tvId);
    await consumeEphemeralScreenshot(tvId);
    await publishEvent({ type: 'unpaired', tvId });
  }

  res.json({ ok: true, deletedHouseholds, transferredHouseholds });
});

// ── Create household ──
app.post('/api/households', requireAuth, async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 60) || `${req.user.name}'s Home`;
  let slug = slugify(req.body?.slug || name);
  const exists = await db.prepare('SELECT id FROM households WHERE slug = ?').get(slug);
  if (exists) {
    slug = `${slug}-${Math.floor(100 + Math.random() * 900)}`;
  }

  const id = generateId('hh_');
  const parentPin = generateRandomPin();
  const now = Date.now();

  await runInTransaction(async (tx) => {
    await db.prepare(`
      INSERT INTO households (id, slug, name, owner_uid, parent_pin, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, slug, name, req.user.uid, parentPin, now);

    await db.prepare(`
      INSERT INTO household_members (household_id, uid, email, role, joined_at)
      VALUES (?, ?, ?, 'owner', ?)
    `).run(id, req.user.uid, req.user.email, now);
  });

  res.status(201).json({ id, slug, name, role: 'owner' });
});

// ── Get household details, members, and TVs ──
app.get('/api/households/:slug', requireAuth, async (req, res) => {
  const household = await getUserHouseholdBySlug(req.params.slug, req.user.uid);
  if (!household) {
    return res.status(404).json({ error: 'Household not found or access denied' });
  }

  const members = await db.prepare(`
    SELECT u.uid, u.email, u.name, u.picture, hm.role, hm.joined_at
    FROM household_members hm
    JOIN users u ON u.uid = hm.uid
    WHERE hm.household_id = ?
    ORDER BY hm.joined_at ASC
  `).all(household.id);

  const tvs = await Promise.all((await db.prepare(`
    SELECT * FROM tvs WHERE household_id = ? ORDER BY created_at ASC
  `).all(household.id)).map((r) => computeLiveTvState(r)));

  const invites = await db.prepare(`
    SELECT token, invited_email, created_at, expires_at
    FROM household_invites
    WHERE household_id = ? AND expires_at > ?
    ORDER BY created_at DESC
  `).all(household.id, Date.now());

  res.json({ household, members, tvs, invites });
});

app.patch('/api/households/:slug', requireAuth, async (req, res) => {
  const household = await getUserHouseholdBySlug(req.params.slug, req.user.uid);
  if (!household) {
    return res.status(404).json({ error: 'Household not found or access denied' });
  }
  if (household.role !== 'owner') {
    return res.status(403).json({ error: 'Only the household owner can rename this household' });
  }
  const name = String(req.body?.name || '').trim().slice(0, 60);
  if (!name) {
    return res.status(400).json({ error: 'Household name is required' });
  }
  await db.prepare('UPDATE households SET name = ? WHERE id = ?').run(name, household.id);
  await broadcastHouseholdRefresh(household.id);
  res.json({ ok: true, name, slug: household.slug });
});

// ── Create household invite (by email and/or shareable link) ──
app.post('/api/households/:slug/invites', requireAuth, async (req, res) => {
  const household = await getUserHouseholdBySlug(req.params.slug, req.user.uid);
  if (!household) {
    return res.status(404).json({ error: 'Household not found or access denied' });
  }
  if (!isLifetimePlan(household.plan)) {
    return sendUpgradeRequired(res, 'Co-parent sharing requires Family Lifetime.');
  }

  const invitedEmail = req.body?.email ? String(req.body.email).trim().toLowerCase() : null;
  const token = generateInviteToken();
  const now = Date.now();
  const expiresAt = now + 7 * 24 * 60 * 60 * 1000; // 7 days

  await db.prepare(`
    INSERT INTO household_invites (token, household_id, invited_email, created_by_uid, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(token, household.id, invitedEmail, req.user.uid, now, expiresAt);

  // If that user already signed in before, add them right away too
  let addedImmediately = false;
  if (invitedEmail) {
    const existingUser = await db.prepare('SELECT uid, email FROM users WHERE LOWER(email) = LOWER(?)').get(invitedEmail);
    if (existingUser) {
      await db.prepare(`
        INSERT INTO household_members (household_id, uid, email, role, joined_at)
        VALUES (?, ?, ?, 'member', ?)
        ON CONFLICT DO NOTHING
      `).run(household.id, existingUser.uid, existingUser.email, now);
      addedImmediately = true;
    }
  }

  res.status(201).json({
    token,
    invitedEmail,
    addedImmediately,
    inviteUrl: `${PUBLIC_BASE_URL}/invite/${token}`,
    expiresAt
  });
});

// ── Public invite preview (never expose invited_email to unauthenticated callers) ──
app.get('/api/invites/:token', async (req, res) => {
  if (!await checkRateLimit(`inv_preview:${getClientIp(req)}`, 30, 60_000)) {
    return res.status(429).json({ error: 'Too many requests' });
  }
  const row = await db.prepare(`
    SELECT i.token, i.expires_at, h.name AS household_name, h.slug AS household_slug
    FROM household_invites i
    JOIN households h ON h.id = i.household_id
    WHERE i.token = ?
  `).get(req.params.token);

  if (!row || row.expires_at < Date.now()) {
    return res.status(404).json({ error: 'Invite link is invalid or expired' });
  }
  res.json(row);
});

// ── Accept invite ──
app.post('/api/invites/:token/accept', requireAuth, async (req, res) => {
  const row = await db.prepare(`
    SELECT i.*, h.slug, h.name
    FROM household_invites i
    JOIN households h ON h.id = i.household_id
    WHERE i.token = ?
  `).get(req.params.token);

  if (!row || row.expires_at < Date.now()) {
    return res.status(404).json({ error: 'Invite link is invalid or expired' });
  }

  if (row.invited_email && row.invited_email.toLowerCase() !== req.user.email.toLowerCase()) {
    return res.status(403).json({ error: 'This invite was issued for a different email address' });
  }

  await db.prepare(`
    INSERT INTO household_members (household_id, uid, email, role, joined_at)
    VALUES (?, ?, ?, 'member', ?)
    ON CONFLICT DO NOTHING
  `).run(row.household_id, req.user.uid, req.user.email, Date.now());

  res.json({ ok: true, slug: row.slug, name: row.name });
});

// ── Owner-only: revoke invite or remove member ──
app.delete('/api/households/:slug/invites/:token', requireAuth, async (req, res) => {
  const household = await getUserHouseholdBySlug(req.params.slug, req.user.uid);
  if (!household || household.role !== 'owner') {
    return res.status(403).json({ error: 'Only household owner can revoke invites' });
  }
  await db.prepare('DELETE FROM household_invites WHERE token = ? AND household_id = ?')
    .run(req.params.token, household.id);
  res.json({ ok: true });
});

app.delete('/api/households/:slug/members/:uid', requireAuth, async (req, res) => {
  const household = await getUserHouseholdBySlug(req.params.slug, req.user.uid);
  if (!household || household.role !== 'owner') {
    return res.status(403).json({ error: 'Only household owner can remove members' });
  }
  if (req.params.uid === req.user.uid) {
    return res.status(400).json({ error: 'Owner cannot remove self' });
  }
  const removedUser = await db.prepare('SELECT email FROM users WHERE uid = ?').get(req.params.uid);
  await runInTransaction(async (tx) => {
    await db.prepare('DELETE FROM household_members WHERE household_id = ? AND uid = ?')
      .run(household.id, req.params.uid);
    if (removedUser?.email) {
      await db.prepare('DELETE FROM household_invites WHERE household_id = ? AND LOWER(invited_email) = LOWER(?)')
        .run(household.id, removedUser.email);
    }
  });
  res.json({ ok: true });
});

// ── Leave current household (member or owner) ──
app.post('/api/households/:slug/leave', requireAuth, async (req, res) => {
  const household = await getUserHouseholdBySlug(req.params.slug, req.user.uid);
  if (!household) {
    return res.status(404).json({ error: 'Household not found' });
  }

  await runInTransaction(async (tx) => {
    await db.prepare('DELETE FROM household_members WHERE household_id = ? AND uid = ?')
      .run(household.id, req.user.uid);
    await db.prepare('DELETE FROM household_invites WHERE household_id = ? AND LOWER(invited_email) = LOWER(?)')
      .run(household.id, req.user.email);

    if (household.role === 'owner') {
      const nextOwner = await db.prepare(`
        SELECT uid FROM household_members WHERE household_id = ? ORDER BY joined_at ASC LIMIT 1
      `).get(household.id);

      if (nextOwner) {
        await db.prepare('UPDATE households SET owner_uid = ? WHERE id = ?').run(nextOwner.uid, household.id);
        await db.prepare("UPDATE household_members SET role = 'owner' WHERE household_id = ? AND uid = ?")
          .run(household.id, nextOwner.uid);
      } else {
        await db.prepare('DELETE FROM households WHERE id = ?').run(household.id);
      }
    }
  });

  res.json({ ok: true });
});

// ── Join existing household by workspace slug + 4-digit Safety PIN ──
app.post('/api/households/join-by-pin', requireAuth, async (req, res) => {
  if (!await checkRateLimit(`join_pin:${req.user.uid}:${getClientIp(req)}`, 5, 5 * 60_000)) {
    return res.status(429).json({ error: 'Too many join attempts. Please wait 5 minutes.' });
  }
  const rawSlug = String(req.body?.slug || '').trim().replace(/^https?:\/\/[^/]+\//i, '').replace(/^\/+|\/+$/g, '');
  const slug = slugify(rawSlug);
  const pin = String(req.body?.pin || '').replace(/\D/g, '');
  if (!slug || pin.length !== 4) {
    return res.status(400).json({ error: 'Enter a valid household slug and 4-digit PIN.' });
  }
  if (!await checkRateLimit(`join_pin_slug:${slug}`, 10, 60 * 60_000)) {
    return res.status(429).json({ error: 'Too many failed PIN attempts for this household. Try again later.' });
  }

  const hh = await db.prepare('SELECT id, slug, name, parent_pin FROM households WHERE slug = ?').get(slug);
  if (!hh || !hh.parent_pin || hh.parent_pin.length !== 4) {
    return res.status(403).json({ error: 'Invalid household slug or PIN.' });
  }
  const pinMatch = crypto.timingSafeEqual(Buffer.from(pin, 'utf8'), Buffer.from(hh.parent_pin, 'utf8'));
  if (!pinMatch) {
    return res.status(403).json({ error: 'Invalid household slug or PIN.' });
  }

  await db.prepare(`
    INSERT INTO household_members (household_id, uid, email, role, joined_at)
    VALUES (?, ?, ?, 'member', ?)
    ON CONFLICT(household_id, uid) DO NOTHING
  `).run(hh.id, req.user.uid, req.user.email, Date.now());

  res.json({ ok: true, slug: hh.slug, name: hh.name });
});

// ── Update 4-digit Emergency Offline Unlock PIN (owner only) ──
app.post('/api/households/:slug/pin', requireAuth, async (req, res) => {
  const household = await getUserHouseholdBySlug(req.params.slug, req.user.uid);
  if (!household || household.role !== 'owner') {
    return res.status(403).json({ error: 'Only the household owner can update the Safety PIN' });
  }
  const pin = String(req.body?.pin || '').replace(/\D/g, '');
  if (pin.length !== 4) {
    return res.status(400).json({ error: 'PIN must be exactly 4 digits' });
  }
  if (/^(\d)\1{3}$/.test(pin) || pin === '1234' || pin === '4321') {
    return res.status(400).json({ error: 'Choose a stronger 4-digit PIN (avoid 1234, 4321, or repeated digits)' });
  }
  await db.prepare('UPDATE households SET parent_pin = ? WHERE id = ?').run(pin, household.id);
  const tvs = await db.prepare('SELECT id FROM tvs WHERE household_id = ?').all(household.id);
  for (const t of tvs) {
    await broadcastTvState(t.id);
  }
  res.json({ ok: true, parentPin: pin });
});

// ── Force sync current household state & PIN to all online devices ──
app.post('/api/households/:slug/sync', requireAuth, async (req, res) => {
  const household = await getUserHouseholdBySlug(req.params.slug, req.user.uid);
  if (!household) {
    return res.status(404).json({ error: 'Household not found' });
  }
  const tvs = await db.prepare('SELECT id FROM tvs WHERE household_id = ?').all(household.id);
  let pushedOnlineCount = 0;
  for (const t of tvs) {
    const sockets = tvConnections.get(t.id);
    if (sockets && sockets.size > 0) pushedOnlineCount += 1;
    await broadcastTvState(t.id);
  }
  res.json({ ok: true, totalDevices: tvs.length, pushedOnlineCount });
});

async function checkPairAttemptRateLimit(req, res) {
  const clientIp = getClientIp(req);
  if (
    !await checkRateLimit(`pair_submit_uid:${req.user.uid}`, 5, 60_000) ||
    !await checkRateLimit(`pair_submit_ip:${clientIp}`, 10, 60_000) ||
    !await checkRateLimit(`pair_submit_uid_hr:${req.user.uid}`, 20, 3_600_000) ||
    !await checkRateLimit(`pair_submit_ip_hr:${clientIp}`, 30, 3_600_000)
  ) {
    res.status(429).json({ error: 'Too many pairing attempts. Please wait before trying again.' });
    return false;
  }
  return true;
}

// ── Pre-validate a pairing code before showing the confirm sheet ──
app.get('/api/tvs/pair-check', requireAuth, async (req, res) => {
  if (!await checkPairAttemptRateLimit(req, res)) return;
  const rawCode = String(req.query.code || '').replace(/\D/g, '');
  if (rawCode.length !== 6) {
    return res.status(400).json({ valid: false, error: 'Invalid pairing code.' });
  }
  const pairing = await db.prepare('SELECT device_type, paired_at, expires_at FROM pairing_codes WHERE code = ?').get(rawCode);
  if (!pairing || pairing.expires_at < Date.now()) {
    return res.status(404).json({ valid: false, error: 'This QR code has expired. Refresh the code on your TV and scan again.' });
  }
  if (pairing.paired_at) {
    return res.status(409).json({ valid: false, error: 'This QR code was already used.' });
  }
  res.json({ valid: true, deviceType: pairing.device_type || 'tv' });
});

// ── Pair a TV using its 6-digit code ──
app.post('/api/tvs/pair', requireAuth, async (req, res) => {
  if (!await checkPairAttemptRateLimit(req, res)) return;
  const rawCode = String(req.body?.code || '').replace(/\D/g, '');
  const tvName = String(req.body?.name || '').trim().slice(0, 50) || 'Living Room TV';
  const householdSlug = String(req.body?.householdSlug || '').trim();

  if (rawCode.length !== 6) {
    return res.status(400).json({ error: 'Enter the 6-digit pairing code shown on the TV' });
  }

  const household = await getUserHouseholdBySlug(householdSlug, req.user.uid);
  if (!household) {
    return res.status(404).json({ error: 'Household not found' });
  }
  if (!isLifetimePlan(household.plan)) {
    const existing = await db.prepare('SELECT COUNT(*) AS count FROM tvs WHERE household_id = ?').get(household.id);
    if ((existing?.count || 0) >= 1) {
      return sendUpgradeRequired(res, 'Free plan is limited to 1 device. Upgrade to Family Lifetime for unlimited TVs & phones.');
    }
  }

  const pairing = await db.prepare('SELECT * FROM pairing_codes WHERE code = ?').get(rawCode);
  if (!pairing || pairing.expires_at < Date.now()) {
    return res.status(404).json({ error: 'Pairing code expired or not found. Refresh code on TV.' });
  }
  if (pairing.paired_at) {
    return res.status(409).json({ error: 'This code was already paired.' });
  }

  const tvId = generateId('tv_');
  const deviceToken = generateDeviceToken();
  const now = Date.now();
  const requestedType = req.body?.deviceType;
  const deviceType = requestedType === 'phone' || requestedType === 'tv'
    ? requestedType
    : (pairing.device_type || 'tv');

  await runInTransaction(async (tx) => {
    await db.prepare(`
      INSERT INTO tvs (id, household_id, name, device_type, device_token, is_online, is_awake, is_locked, is_paused, remaining_seconds, created_at)
      VALUES (?, ?, ?, ?, ?, 0, 1, 0, 0, 0, ?)
    `).run(tvId, household.id, tvName, deviceType, deviceToken, now);

    await db.prepare(`
      UPDATE pairing_codes
      SET device_token = ?, tv_id = ?, household_id = ?, tv_name = ?, paired_at = ?
      WHERE code = ?
    `).run(deviceToken, tvId, household.id, tvName, now, rawCode);
  });

  const tv = await computeLiveTvState(await db.prepare('SELECT * FROM tvs WHERE id = ?').get(tvId));
  await broadcastHouseholdRefresh(household.id);
  res.status(201).json({ tv });
});

async function freezeActiveTimer(tvId, now = Date.now()) {
  const row = await db.prepare('SELECT * FROM tvs WHERE id = ?').get(tvId);
  if (!row) return;
  const live = await computeLiveTvState(row, now);
  if (!live.isLocked && !live.isPaused && live.remainingSeconds > 0 && row.timer_ends_at) {
    await db.prepare(`
      UPDATE tvs
      SET remaining_seconds = ?, timer_ends_at = NULL, auto_paused = 1
      WHERE id = ?
    `).run(live.remainingSeconds, tvId);
  }
}

async function resumeAutoPausedTimer(tvId, now = Date.now()) {
  const row = await db.prepare('SELECT * FROM tvs WHERE id = ?').get(tvId);
  if (!row) return;
  if (!row.is_locked && !row.is_paused && row.auto_paused && Number(row.remaining_seconds || 0) > 0) {
    const secs = Number(row.remaining_seconds);
    await db.prepare(`
      UPDATE tvs
      SET timer_ends_at = ?, auto_paused = 0
      WHERE id = ?
    `).run(now + secs * 1000, tvId);
  }
}

function getActorDisplayName(user) {
  const name = String(user?.name || '').trim();
  if (name) return name;
  const email = String(user?.email || '').trim();
  if (email) return email.split('@')[0];
  return 'Parent';
}

const LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function formatUsageDate(nowMs, tzOffsetMinutes = 420) {
  const d = new Date(nowMs + Number(tzOffsetMinutes || 0) * 60_000);
  return d.toISOString().slice(0, 10);
}

async function pruneExpiredLogs(tvId = null, now = Date.now()) {
  const cutoff = now - LOG_RETENTION_MS;
  const cutoffDate = new Date(cutoff).toISOString().slice(0, 10);
  if (tvId) {
    await db.prepare('DELETE FROM device_logs WHERE tv_id = ? AND created_at < ?').run(tvId, cutoff);
    await db.prepare('DELETE FROM device_app_usage WHERE tv_id = ? AND usage_date < ?').run(tvId, cutoffDate);
  } else {
    await db.prepare('DELETE FROM device_logs WHERE created_at < ?').run(cutoff);
    await db.prepare('DELETE FROM device_app_usage WHERE usage_date < ?').run(cutoffDate);
  }
}

async function logDeviceAction({ tvId, householdId, actorName, action, detail, now = Date.now() }) {
  try {
    await db.prepare(`
      INSERT INTO device_logs (tv_id, household_id, actor_name, action, detail, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(tvId, householdId, String(actorName || 'Parent').slice(0, 60), String(action || ''), detail ? String(detail).slice(0, 120) : null, now);
    await pruneExpiredLogs(tvId, now);
  } catch {}
}

// ── Instant TV controls ──
app.post('/api/tvs/:id/control', requireAuth, async (req, res) => {
  const row = await getTvForUser(req.params.id, req.user.uid);
  if (!row) {
    return res.status(404).json({ error: 'TV not found' });
  }

  const action = String(req.body?.action || '').trim();
  const now = Date.now();
  const live = await computeLiveTvState(row, now);
  const actorName = getActorDisplayName(req.user);
  let logDetail = null;

  if (action === 'start') {
    await deletePendingTimeRequest(row.id);
    const minutes = Math.max(1, Math.min(720, Number(req.body?.minutes || 10)));
    const secs = Math.round(minutes * 60);
    const isActive = isTvActiveNow(row);
    await db.prepare(`
      UPDATE tvs
      SET is_locked = 0, is_paused = 0, bedtime_active = 0, auto_paused = ?, remaining_seconds = ?, timer_ends_at = ?
      WHERE id = ?
    `).run(isActive ? 0 : 1, secs, isActive ? now + secs * 1000 : null, row.id);
    logDetail = `gave +${minutes}m`;
  } else if (action === 'add' || action === 'approve_time') {
    await deletePendingTimeRequest(row.id);
    const minutes = Math.max(1, Math.min(240, Number(req.body?.minutes || (action === 'approve_time' ? 15 : 5))));
    const extraSecs = Math.round(minutes * 60);
    const nextRemaining = (live.isLocked ? 0 : live.remainingSeconds) + extraSecs;
    const isActive = !live.isPaused && isTvActiveNow(row);
    const autoPaused = !live.isPaused && !isActive ? 1 : 0;
    const nextEndsAt = isActive ? now + nextRemaining * 1000 : null;
    await db.prepare(`
      UPDATE tvs
      SET is_locked = 0, bedtime_active = 0, auto_paused = ?, remaining_seconds = ?, timer_ends_at = ?
      WHERE id = ?
    `).run(autoPaused, nextRemaining, nextEndsAt, row.id);
    logDetail = `gave +${minutes}m`;
  } else if (action === 'dismiss_time') {
    await deletePendingTimeRequest(row.id);
    logDetail = 'declined time request';
  } else if (action === 'pause') {
    if (!live.isLocked && live.remainingSeconds > 0) {
      await db.prepare(`
        UPDATE tvs SET is_paused = 1, auto_paused = 0, remaining_seconds = ?, timer_ends_at = NULL WHERE id = ?
      `).run(live.remainingSeconds, row.id);
      logDetail = 'paused timer';
    }
  } else if (action === 'resume') {
    if (!live.isLocked && live.remainingSeconds > 0) {
      await db.prepare(`
        UPDATE tvs SET is_paused = 0, auto_paused = 0, timer_ends_at = ? WHERE id = ?
      `).run(now + live.remainingSeconds * 1000, row.id);
      logDetail = 'resumed timer';
    }
  } else if (action === 'lock') {
    await db.prepare(`
      UPDATE tvs SET is_locked = 1, is_paused = 0, auto_paused = 0, remaining_seconds = 0, timer_ends_at = NULL WHERE id = ?
    `).run(row.id);
    logDetail = 'locked device';
  } else if (action === 'unlock') {
    await deletePendingTimeRequest(row.id);
    await db.prepare(`
      UPDATE tvs SET is_locked = 0, is_paused = 0, bedtime_active = 0, auto_paused = 0, remaining_seconds = 0, timer_ends_at = NULL WHERE id = ?
    `).run(row.id);
    logDetail = 'unlocked device';
  } else if (action === 'mute' || action === 'unmute') {
    await db.prepare('UPDATE tvs SET is_muted = ? WHERE id = ?').run(action === 'mute' ? 1 : 0, row.id);
    logDetail = action === 'mute' ? 'muted audio' : 'unmuted audio';
  } else if (action === 'sleep') {
    await deletePendingTimeRequest(row.id);
    await db.prepare(`
      UPDATE tvs
      SET is_locked = 1, is_paused = 0, is_muted = 1, remaining_seconds = 0, timer_ends_at = NULL
      WHERE id = ?
    `).run(row.id);
    const tvSockets = tvConnections.get(row.id);
    if (tvSockets) {
      for (const ws of tvSockets) {
        sendJson(ws, { type: 'sleep_tv' });
      }
    }
    logDetail = 'put TV to sleep';
  } else if (action === 'rename') {
    const newName = String(req.body?.name || '').trim().slice(0, 50);
    if (!newName) return res.status(400).json({ error: 'Name required' });
    await db.prepare('UPDATE tvs SET name = ? WHERE id = ?').run(newName, row.id);
    logDetail = `renamed to ${newName}`;
  } else if (action === 'schedule') {
    const rawLimit = req.body?.dailyLimitMinutes;
    const hasDaily = rawLimit !== null && rawLimit !== undefined && rawLimit !== '' && Number(rawLimit) > 0;
    const rawWeekend = req.body?.weekendLimitMinutes;
    const hasWeekend = hasDaily && rawWeekend !== null && rawWeekend !== undefined && rawWeekend !== '' && Number(rawWeekend) > 0;
    const resetHour = Math.max(0, Math.min(23, Math.round(Number(req.body?.resetHour ?? row.daily_reset_hour ?? 6))));
    const tzOffset = Math.max(-720, Math.min(840, Math.round(Number(req.body?.tzOffsetMinutes ?? row.tz_offset_minutes ?? 420))));
    const bedtimeEnabled = req.body?.bedtimeEnabled ? 1 : 0;
    const bedtimeStartHour = Math.max(0, Math.min(23, Math.round(Number(req.body?.bedtimeStartHour ?? row.bedtime_start_hour ?? 21))));
    const bedtimeEndHour = Math.max(0, Math.min(23, Math.round(Number(req.body?.bedtimeEndHour ?? row.bedtime_end_hour ?? 6))));
    const inBedtime = Boolean(bedtimeEnabled) && isBedtimeNow(now, tzOffset, bedtimeStartHour, bedtimeEndHour);
    const bedtimeKey = inBedtime ? getLocalScheduleKey(now, tzOffset, bedtimeEndHour) : null;

    if (!hasDaily) {
      await db.prepare(`
        UPDATE tvs
        SET daily_limit_minutes = NULL,
            weekend_limit_minutes = NULL,
            last_daily_reset_key = NULL,
            tz_offset_minutes = ?,
            bedtime_enabled = ?,
            bedtime_start_hour = ?,
            bedtime_end_hour = ?,
            bedtime_active = ?,
            last_bedtime_key = ?,
            is_locked = CASE WHEN ? = 1 THEN 1 ELSE is_locked END,
            is_paused = CASE WHEN ? = 1 THEN 0 ELSE is_paused END,
            timer_ends_at = CASE WHEN ? = 1 THEN NULL ELSE timer_ends_at END
        WHERE id = ?
      `).run(
        tzOffset,
        bedtimeEnabled,
        bedtimeStartHour,
        bedtimeEndHour,
        inBedtime ? 1 : 0,
        bedtimeKey,
        inBedtime ? 1 : 0,
        inBedtime ? 1 : 0,
        inBedtime ? 1 : 0,
        row.id
      );
      logDetail = bedtimeEnabled ? `set bedtime ${bedtimeStartHour}:00-${bedtimeEndHour}:00` : 'cleared daily limit';
    } else {
      const limitMins = Math.max(1, Math.min(720, Math.round(Number(rawLimit))));
      const weekendMins = hasWeekend ? Math.max(1, Math.min(720, Math.round(Number(rawWeekend)))) : null;
      const allowanceNow = isWeekendLocal(now, tzOffset) && weekendMins ? weekendMins : limitMins;
      const key = getLocalScheduleKey(now, tzOffset, resetHour);
      const secs = allowanceNow * 60;
      const isActive = isTvActiveNow(row);
      await db.prepare(`
        UPDATE tvs
        SET daily_limit_minutes = ?,
            weekend_limit_minutes = ?,
            daily_reset_hour = ?,
            tz_offset_minutes = ?,
            last_daily_reset_key = ?,
            bedtime_enabled = ?,
            bedtime_start_hour = ?,
            bedtime_end_hour = ?,
            bedtime_active = ?,
            last_bedtime_key = ?,
            is_locked = ?,
            is_paused = 0,
            auto_paused = ?,
            remaining_seconds = ?,
            timer_ends_at = ?
        WHERE id = ?
      `).run(
        limitMins,
        weekendMins,
        resetHour,
        tzOffset,
        key,
        bedtimeEnabled,
        bedtimeStartHour,
        bedtimeEndHour,
        inBedtime ? 1 : 0,
        bedtimeKey,
        inBedtime ? 1 : 0,
        inBedtime || !isActive ? 1 : 0,
        secs,
        !inBedtime && isActive ? now + secs * 1000 : null,
        row.id
      );
      logDetail = weekendMins
        ? `set ${limitMins}m weekday / ${weekendMins}m weekend`
        : `set ${limitMins}m daily limit`;
    }
  } else if (action === 'app_rules') {
    if (!isLifetimePlan(row.household_plan)) {
      return sendUpgradeRequired(res, 'Per-app blocking & limits require Family Lifetime.');
    }
    const rawBlocked = Array.isArray(req.body?.blockedApps) ? req.body.blockedApps : [];
    const blockedApps = Array.from(
      new Set(
        rawBlocked
          .map((p) => String(p || '').trim().slice(0, 120))
          .filter((p) => /^[a-zA-Z0-9._-]+$/.test(p))
      )
    ).slice(0, 50);

    const rawLimits = req.body?.appLimits && typeof req.body.appLimits === 'object' ? req.body.appLimits : {};
    const appLimits = {};
    for (const [pkg, mins] of Object.entries(rawLimits)) {
      const cleanPkg = String(pkg || '').trim().slice(0, 120);
      const n = Math.round(Number(mins));
      if (/^[a-zA-Z0-9._-]+$/.test(cleanPkg) && Number.isFinite(n) && n >= 1 && n <= 720) {
        appLimits[cleanPkg] = n;
      }
      if (Object.keys(appLimits).length >= 50) break;
    }

    const guardSettingsApps = req.body?.guardSettingsApps ? 1 : 0;
    await db.prepare(`
      UPDATE tvs
      SET blocked_apps_json = ?,
          app_limits_json = ?,
          guard_settings_apps = ?
      WHERE id = ?
    `).run(JSON.stringify(blockedApps), JSON.stringify(appLimits), guardSettingsApps, row.id);
    logDetail = `updated app rules (${blockedApps.length} blocked, ${Object.keys(appLimits).length} limited)`;
  } else {
    return res.status(400).json({ error: `Unknown action: ${action}` });
  }

  if (logDetail) {
    await logDeviceAction({ tvId: row.id, householdId: row.household_id, actorName, action, detail: logDetail, now });
  }

  await broadcastTvState(row.id);
  const updated = await computeLiveTvState(await db.prepare('SELECT * FROM tvs WHERE id = ?').get(row.id));
  res.json({ tv: updated });
});

app.get('/api/tvs/:id/app-rules', requireAuth, async (req, res) => {
  const row = await getTvForUser(req.params.id, req.user.uid);
  if (!row) {
    return res.status(404).json({ error: 'Device not found' });
  }
  if (!isLifetimePlan(row.household_plan)) {
    return sendUpgradeRequired(res, 'Per-app blocking & limits require Family Lifetime.');
  }
  const knownApps = await db.prepare(`
    SELECT package_name AS "packageName",
           MAX(app_name) AS "appName",
           MAX(seconds_used) AS "secondsUsed"
    FROM device_app_usage
    WHERE tv_id = ?
    GROUP BY package_name
    ORDER BY "secondsUsed" DESC
    LIMIT 40
  `).all(row.id);

  res.json({
    blockedApps: parseJsonSafe(row.blocked_apps_json, []),
    appLimits: parseJsonSafe(row.app_limits_json, {}),
    guardSettingsApps: Boolean(row.guard_settings_apps),
    knownApps
  });
});

app.get('/api/tvs/:id/logs', requireAuth, async (req, res) => {
  const row = await getTvForUser(req.params.id, req.user.uid);
  if (!row) {
    return res.status(404).json({ error: 'Device not found' });
  }
  if (!isLifetimePlan(row.household_plan)) {
    return sendUpgradeRequired(res, '7-day activity logs require Family Lifetime.');
  }
  const now = Date.now();
  await pruneExpiredLogs(row.id, now);
  const cutoff = now - LOG_RETENTION_MS;
  const logs = await db.prepare(`
    SELECT id, actor_name AS "actorName", action, detail, created_at AS "createdAt"
    FROM device_logs
    WHERE tv_id = ? AND created_at >= ?
    ORDER BY created_at DESC, id DESC
    LIMIT 200
  `).all(row.id, cutoff);
  res.json({ logs });
});

app.get('/api/tvs/:id/usage', requireAuth, async (req, res) => {
  const row = await getTvForUser(req.params.id, req.user.uid);
  if (!row) {
    return res.status(404).json({ error: 'Device not found' });
  }
  if (!isLifetimePlan(row.household_plan)) {
    return sendUpgradeRequired(res, '7-day app usage breakdown requires Family Lifetime.');
  }
  const now = Date.now();
  await pruneExpiredLogs(row.id, now);
  const cutoffDate = new Date(now - LOG_RETENTION_MS).toISOString().slice(0, 10);
  const rows = await db.prepare(`
    SELECT usage_date AS "usageDate", package_name AS "packageName", app_name AS "appName", seconds_used AS "secondsUsed"
    FROM device_app_usage
    WHERE tv_id = ? AND usage_date >= ?
    ORDER BY usage_date DESC, seconds_used DESC
  `).all(row.id, cutoffDate);

  const byDate = new Map();
  for (const r of rows) {
    if (!byDate.has(r.usageDate)) {
      byDate.set(r.usageDate, { date: r.usageDate, totalSeconds: 0, apps: [] });
    }
    const day = byDate.get(r.usageDate);
    day.totalSeconds += Number(r.secondsUsed || 0);
    day.apps.push({
      packageName: r.packageName,
      appName: r.appName,
      secondsUsed: Number(r.secondsUsed || 0)
    });
  }
  res.json({ days: Array.from(byDate.values()) });
});

app.delete('/api/tvs/:id', requireAuth, async (req, res) => {
  const row = await getTvForUser(req.params.id, req.user.uid);
  if (!row) return res.status(404).json({ error: 'TV not found' });
  await db.prepare('DELETE FROM tvs WHERE id = ?').run(row.id);

  await publishEvent({ type: 'unpaired', tvId: row.id });
  await broadcastHouseholdRefresh(row.household_id);
  res.json({ ok: true });
});

// ── Parent requests a live screenshot from the TV ──
app.post('/api/tvs/:id/screenshot', requireAuth, async (req, res) => {
  const row = await getTvForUser(req.params.id, req.user.uid);
  if (!row) return res.status(404).json({ error: 'TV not found' });
  if (!isLifetimePlan(row.household_plan)) {
    return sendUpgradeRequired(res, 'Live screen preview requires Family Lifetime.');
  }

  const requestId = generateId('shot_');
  await setPendingScreenshot(row.id, { requestId, requestedAt: Date.now() }, EPHEMERAL_SCREENSHOT_TTL_SEC);

  const sockets = tvConnections.get(row.id);
  const pushedOverWs = Boolean(sockets && sockets.size > 0);
  await publishEvent({ type: 'take_screenshot', tvId: row.id, requestId });

  res.json({ ok: true, requestId, pushedOverWs });
});

app.get('/api/tvs/:id/screenshot', requireAuth, async (req, res) => {
  const row = await getTvForUser(req.params.id, req.user.uid);
  if (!row) return res.status(404).json({ error: 'TV not found' });
  if (!isLifetimePlan(row.household_plan)) {
    return sendUpgradeRequired(res, 'Live screen preview requires Family Lifetime.');
  }

  const cached = await consumeEphemeralScreenshot(row.id);

  res.json({
    tvId: row.id,
    imageDataUrl: cached ? cached.imageDataUrl : null,
    capturedAt: cached ? cached.capturedAt : null
  });
});

// ══════════════════════════════════════════════════════════════
// 📺 Android TV Device Endpoints
// ══════════════════════════════════════════════════════════════

async function getTvByDeviceToken(req) {
  const authHeader = req.headers.authorization || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const token = req.headers['x-device-token'] || bearer || '';
  if (!token) return null;
  return await db.prepare('SELECT * FROM tvs WHERE device_token = ?').get(String(token));
}

app.post('/api/tv/pair/request', async (req, res) => {
  if (!await checkRateLimit(`pair_req:${getClientIp(req)}`, 15, 60_000)) {
    return res.status(429).json({ error: 'Too many code requests. Please wait a minute.' });
  }
  const code = await generateSixDigitCode();
  const pairSecret = crypto.randomBytes(24).toString('hex');
  const now = Date.now();
  const expiresAt = now + 10 * 60 * 1000; // 10 minutes
  const deviceType = req.body?.deviceType === 'phone' ? 'phone' : 'tv';
  await db.prepare(`
    INSERT INTO pairing_codes (code, pair_secret, device_type, device_token, tv_id, household_id, tv_name, paired_at, expires_at)
    VALUES (?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?)
    ON CONFLICT(code) DO UPDATE SET
      pair_secret = EXCLUDED.pair_secret,
      device_type = EXCLUDED.device_type,
      device_token = NULL,
      tv_id = NULL,
      household_id = NULL,
      tv_name = NULL,
      paired_at = NULL,
      expires_at = EXCLUDED.expires_at
  `).run(code, pairSecret, deviceType, expiresAt);

  res.json({
    code,
    pairSecret,
    deviceType,
    displayCode: `${code.slice(0, 3)}-${code.slice(3)}`,
    pairUrl: `${PUBLIC_BASE_URL}/?pair=${code}&type=${deviceType}`,
    expiresInSeconds: 600
  });
});

app.get('/api/tv/pair/status', async (req, res) => {
  if (!await checkRateLimit(`pair_status:${getClientIp(req)}`, 60, 60_000)) {
    return res.status(429).json({ error: 'Too many status checks' });
  }
  const code = String(req.query.code || '').replace(/\D/g, '');
  const secret = String(req.headers['x-pair-secret'] || req.query.secret || '').trim();
  if (!code || !secret) return res.status(400).json({ error: 'Missing code or secret' });

  const row = await db.prepare(`
    SELECT p.*, h.name AS household_name
    FROM pairing_codes p
    LEFT JOIN households h ON h.id = p.household_id
    WHERE p.code = ?
  `).get(code);

  if (!row || row.expires_at < Date.now()) {
    return res.status(404).json({ expired: true, paired: false });
  }
  const secretBuf = Buffer.from(secret);
  const expectedBuf = Buffer.from(row.pair_secret || '');
  if (!row.pair_secret || secretBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(secretBuf, expectedBuf)) {
    return res.status(403).json({ error: 'Invalid pairing secret' });
  }

  if (!row.paired_at || !row.device_token) {
    return res.json({ paired: false, expired: false });
  }

  // One-time retrieval: clear device_token from pairing_codes after handing it off
  await db.prepare('UPDATE pairing_codes SET device_token = NULL WHERE code = ?').run(code);

  res.json({
    paired: true,
    expired: false,
    deviceToken: row.device_token,
    tvId: row.tv_id,
    tvName: row.tv_name,
    householdName: row.household_name || 'Home'
  });
});

app.post('/api/tv/request-time', async (req, res) => {
  const tv = await getTvByDeviceToken(req);
  if (!tv) return res.status(401).json({ error: 'Invalid device token' });
  if (!await checkRateLimit(`req_time:${tv.id}`, 1, 60_000)) {
    return res.status(429).json({ error: 'Already sent — please wait a minute.' });
  }
  const now = Date.now();
  const minutes = Math.max(5, Math.min(30, Number(req.body?.minutes || 15)));
  const approveToken = crypto.randomBytes(24).toString('hex');
  await setPendingTimeRequest(tv.id, {
    requestedMinutes: minutes,
    requestedAt: now,
    expiresAt: now + 5 * 60_000,
    approveToken
  }, 600);
  await logDeviceAction({ tvId: tv.id, householdId: tv.household_id, actorName: tv.name, action: 'request_time', detail: `asked for +${minutes}m`, now });
  await broadcastTvState(tv.id);

  // Send Apple-style email fallback to household parents (max once per 15 min per device)
  if (await checkRateLimit(`req_time_email:${tv.id}`, 1, 15 * 60_000)) {
    const hh = await db.prepare('SELECT name, slug FROM households WHERE id = ?').get(tv.household_id);
    const members = await db.prepare('SELECT DISTINCT email FROM household_members WHERE household_id = ? AND email IS NOT NULL').all(tv.household_id);
    const recipients = members.map((m) => String(m.email || '').trim()).filter(Boolean);
    if (recipients.length > 0 && hh) {
      const approveUrl = `${PUBLIC_BASE_URL}/api/tv/time-request/approve?token=${encodeURIComponent(approveToken)}`;
      const dashboardUrl = `${PUBLIC_BASE_URL}/${encodeURIComponent(hh.slug)}`;
      const { subject, text, html } = buildTimeRequestEmail({
        tvName: tv.name,
        householdName: hh.name,
        minutes,
        approveUrl,
        dashboardUrl
      });
      sendEmail({ to: recipients, subject, text, html }).catch(() => {});
    }
  }

  res.json({ ok: true, requestedMinutes: minutes });
});

app.get('/api/tv/time-request/approve', async (req, res) => {
  const token = String(req.query.token || '').trim();
  if (!token) {
    return res.status(400).send(renderEmailActionPage('Invalid Link', 'This approval link is missing or invalid.', `${PUBLIC_BASE_URL}/`, false));
  }
  const now = Date.now();
  const found = await getPendingTimeRequestByToken(token);
  const matchedTvId = found?.tvId || null;
  const matchedReq = found?.reqInfo || null;
  if (!matchedTvId || !matchedReq || matchedReq.expiresAt <= now) {
    if (matchedTvId) await deletePendingTimeRequest(matchedTvId);
    return res.status(410).send(renderEmailActionPage('Link Expired', 'This request has expired or was already handled.', `${PUBLIC_BASE_URL}/`, false));
  }

  const row = await db.prepare('SELECT * FROM tvs WHERE id = ?').get(matchedTvId);
  if (!row) {
    await deletePendingTimeRequest(matchedTvId);
    return res.status(404).send(renderEmailActionPage('Device Not Found', 'This device is no longer paired.', `${PUBLIC_BASE_URL}/`, false));
  }

  const hh = await db.prepare('SELECT slug FROM households WHERE id = ?').get(row.household_id);
  const dashboardUrl = hh ? `${PUBLIC_BASE_URL}/${encodeURIComponent(hh.slug)}` : `${PUBLIC_BASE_URL}/`;

  await deletePendingTimeRequest(row.id);
  const live = await computeLiveTvState(row, now);
  const extraSecs = Math.round(matchedReq.requestedMinutes * 60);
  const nextRemaining = (live.isLocked ? 0 : live.remainingSeconds) + extraSecs;
  const nextEndsAt = live.isPaused ? null : now + nextRemaining * 1000;
  await db.prepare(`
    UPDATE tvs
    SET is_locked = 0, remaining_seconds = ?, timer_ends_at = ?
    WHERE id = ?
  `).run(nextRemaining, nextEndsAt, row.id);
  await logDeviceAction({ tvId: row.id, householdId: row.household_id, actorName: 'Parent (email)', action: 'approve_time', detail: `gave +${matchedReq.requestedMinutes}m`, now });
  await broadcastTvState(row.id);

  return res.send(renderEmailActionPage(
    `Added ${matchedReq.requestedMinutes} Minutes`,
    `${row.name} is now unlocked for ${matchedReq.requestedMinutes} minutes.`,
    dashboardUrl,
    true
  ));
});

app.get('/api/tv/poll', async (req, res) => {
  const row = await getTvByDeviceToken(req);
  if (!row) return res.status(401).json({ error: 'Invalid or unpaired device token', unpaired: true });

  const now = Date.now();
  const prevWrite = lastSeenWriteAt.get(row.id) || 0;
  if (!row.is_online || now - prevWrite >= LAST_SEEN_DEBOUNCE_MS) {
    lastSeenWriteAt.set(row.id, now);
    await db.prepare('UPDATE tvs SET is_online = 1, last_seen_at = ? WHERE id = ?').run(now, row.id);
  }
  const state = await computeLiveTvState({ ...row, is_online: 1, last_seen_at: now }, now);
  const pendingShot = await getPendingScreenshot(row.id);
  const pendingScreenshot = pendingShot && now - pendingShot.requestedAt < 30_000
    ? pendingShot.requestId
    : null;
  res.json({ ...state, pendingScreenshotRequestId: pendingScreenshot });
});

app.post('/api/tv/screenshot', async (req, res) => {
  const row = await getTvByDeviceToken(req);
  if (!row) return res.status(401).json({ error: 'Invalid device token', unpaired: true });

  const now = Date.now();
  const error = req.body?.error ? String(req.body.error).slice(0, 200) : null;
  const imageDataUrl = req.body?.imageDataUrl ? String(req.body.imageDataUrl) : null;

  await deletePendingScreenshot(row.id);

  const isValidRasterImage = Boolean(
    imageDataUrl &&
    imageDataUrl.length <= 1_500_000 &&
    /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(imageDataUrl)
  );
  if (isValidRasterImage) {
    await db.prepare(`
      UPDATE tvs
      SET is_online = 1, last_seen_at = ?
      WHERE id = ?
    `).run(now, row.id);

    await setEphemeralScreenshot(row.id, { imageDataUrl, capturedAt: now }, EPHEMERAL_SCREENSHOT_TTL_SEC);
  }

  await publishEvent({
    type: 'tv_screenshot',
    tvId: row.id,
    householdId: row.household_id,
    imageDataUrl,
    capturedAt: now,
    error
  });

  res.json({ ok: true, capturedAt: now });
});

app.post('/api/tv/ack', async (req, res) => {
  const row = await getTvByDeviceToken(req);
  if (!row) return res.status(401).json({ error: 'Invalid device token', unpaired: true });

  const now = Date.now();
  const isAwake = req.body?.isAwake !== undefined ? (req.body.isAwake ? 1 : 0) : row.is_awake;
  const appVersion = req.body?.appVersion ? String(req.body.appVersion).slice(0, 32) : row.app_version;
  const enforcementMode = req.body?.enforcementMode ? String(req.body.enforcementMode).slice(0, 32) : row.enforcement_mode;

  await db.prepare(`
    UPDATE tvs
    SET is_online = 1, is_awake = ?, app_version = ?, enforcement_mode = ?, last_seen_at = ?
    WHERE id = ?
  `).run(isAwake, appVersion, enforcementMode, now, row.id);

  await broadcastTvState(row.id);
  res.json({ ok: true });
});

app.post('/api/tv/usage', async (req, res) => {
  const row = await getTvByDeviceToken(req);
  if (!row) return res.status(401).json({ error: 'Invalid device token', unpaired: true });

  const now = Date.now();
  const rawDate = String(req.body?.date || '').trim();
  const usageDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
    ? rawDate
    : formatUsageDate(now, row.tz_offset_minutes);

  const rawApps = Array.isArray(req.body?.apps) ? req.body.apps.slice(0, 30) : [];
  const upsertSql = `
    INSERT INTO device_app_usage (tv_id, usage_date, package_name, app_name, seconds_used, updated_at)
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT(tv_id, usage_date, package_name) DO UPDATE SET
      app_name = EXCLUDED.app_name,
      seconds_used = GREATEST(device_app_usage.seconds_used, EXCLUDED.seconds_used),
      updated_at = EXCLUDED.updated_at
  `;

  let count = 0;
  await runInTransaction(async (tx) => {
    for (const item of rawApps) {
      const pkg = String(item?.packageName || '').trim().slice(0, 120);
      const appName = String(item?.appName || pkg).trim().slice(0, 80);
      const secs = Math.max(0, Math.min(86400, Math.round(Number(item?.secondsUsed || 0))));
      if (!pkg || secs <= 0) continue;
      await tx.run(upsertSql, [row.id, usageDate, pkg, appName, secs, now]);
      count++;
    }
  });
  await pruneExpiredLogs(row.id, now);
  if (count > 0) {
    await broadcastTvState(row.id);
  }
  res.json({ ok: true, date: usageDate, count });
});

// ══════════════════════════════════════════════════════════════
// ✉️ Contact / Support Form (forwards to hafid.setiawan@gmail.com)
// ══════════════════════════════════════════════════════════════
const CONTACT_FORWARD_EMAIL = process.env.CONTACT_FORWARD_EMAIL || 'hafid.setiawan@gmail.com';

async function sendEmail({ to, subject, text, html, replyTo }) {
  if (process.env.NODE_ENV === 'test') return false;
  const recipients = Array.isArray(to) ? to : [to];

  // Option 1: Resend HTTP API
  const resendKey = process.env.RESEND_KEY || process.env.RESEND_API_KEY;
  if (resendKey) {
    const payload = {
      from: process.env.RESEND_FROM || 'Screen Time Control <onboarding@resend.dev>',
      to: recipients,
      subject,
      text
    };
    if (html) payload.html = html;
    if (replyTo) payload.reply_to = replyTo;
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });
    if (!r.ok) {
      const errText = await r.text().catch(() => '');
      throw new Error(`Resend failed (${r.status}): ${errText}`);
    }
    return true;
  }

  // Option 2: SMTP / Gmail App Password fallback
  const smtpUser = process.env.SMTP_USER || process.env.GMAIL_USER;
  const smtpPass = process.env.SMTP_PASS || process.env.GMAIL_APP_PASSWORD;
  if (smtpUser && smtpPass) {
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: Number(process.env.SMTP_PORT || 465),
      secure: process.env.SMTP_SECURE ? process.env.SMTP_SECURE === 'true' : true,
      auth: { user: smtpUser, pass: smtpPass }
    });
    await transporter.sendMail({
      from: process.env.SMTP_FROM || `"Screen Time Control" <${smtpUser}>`,
      to: recipients.join(', '),
      replyTo,
      subject,
      text,
      html
    });
    return true;
  }

  return false;
}

function escapeHtmlServer(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildTimeRequestEmail({ tvName, householdName, minutes, approveUrl, dashboardUrl }) {
  const safeTv = escapeHtmlServer(tvName);
  const safeHh = escapeHtmlServer(householdName);
  const subject = `${tvName} is asking for ${minutes} more minutes`;
  const text = `${tvName} (${householdName}) is asking for ${minutes} more minutes of screen time.\n\nAllow ${minutes} minutes: ${approveUrl}\nOpen dashboard: ${dashboardUrl}\n`;
  const html = `<!doctype html>
<html>
<body style="margin:0;padding:0;background-color:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1d1d1f;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f5f5f7;padding:40px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:460px;background-color:#ffffff;border-radius:20px;padding:36px 32px;box-shadow:0 2px 12px rgba(0,0,0,0.04);">
          <tr>
            <td align="center" style="padding-bottom:18px;">
              <div style="width:48px;height:48px;border-radius:14px;background-color:#e8f5f1;color:#008069;font-size:22px;line-height:48px;font-weight:700;">⏱</div>
            </td>
          </tr>
          <tr>
            <td align="center" style="font-size:22px;font-weight:700;letter-spacing:-0.02em;line-height:1.25;padding-bottom:8px;">
              ${safeTv}
            </td>
          </tr>
          <tr>
            <td align="center" style="font-size:15px;color:#6e6e73;line-height:1.5;padding-bottom:28px;">
              Asking for <strong style="color:#1d1d1f;">${minutes} more minutes</strong> in ${safeHh}.
            </td>
          </tr>
          <tr>
            <td align="center" style="padding-bottom:18px;">
              <a href="${approveUrl}" style="display:inline-block;background-color:#008069;color:#ffffff;text-decoration:none;font-size:15px;font-weight:600;padding:14px 28px;border-radius:999px;">
                Allow ${minutes} Minutes
              </a>
            </td>
          </tr>
          <tr>
            <td align="center" style="padding-bottom:6px;">
              <a href="${dashboardUrl}" style="font-size:13px;color:#6e6e73;text-decoration:underline;">
                Open Dashboard
              </a>
            </td>
          </tr>
        </table>
        <div style="padding-top:18px;font-size:12px;color:#86868b;">
          Screen Time Control • tv.playz.id
        </div>
      </td>
    </tr>
  </table>
</body>
</html>`;
  return { subject, text, html };
}

function renderEmailActionPage(title, message, dashboardUrl, isSuccess) {
  const safeTitle = escapeHtmlServer(title);
  const safeMsg = escapeHtmlServer(message);
  const badgeBg = isSuccess ? '#e8f5f1' : '#fef2f2';
  const badgeColor = isSuccess ? '#008069' : '#dc2626';
  const icon = isSuccess ? '✓' : '!';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeTitle} | Screen Time Control</title>
</head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','Segoe UI',Roboto,sans-serif;color:#1d1d1f;padding:24px;">
  <div style="max-width:400px;width:100%;background:#ffffff;border-radius:22px;padding:36px 28px;text-align:center;box-shadow:0 4px 20px rgba(0,0,0,0.06);">
    <div style="width:52px;height:52px;border-radius:16px;background:${badgeBg};color:${badgeColor};font-size:24px;font-weight:700;line-height:52px;margin:0 auto 16px;">${icon}</div>
    <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;letter-spacing:-0.02em;">${safeTitle}</h1>
    <p style="margin:0 0 24px;font-size:15px;color:#6e6e73;line-height:1.5;">${safeMsg}</p>
    <a href="${dashboardUrl}" style="display:inline-block;background:#008069;color:#ffffff;text-decoration:none;font-size:15px;font-weight:600;padding:12px 26px;border-radius:999px;">Open Dashboard</a>
  </div>
</body>
</html>`;
}

async function forwardContactEmail({ email, message, id, topic = 'support' }) {
  const prefix = topic === 'data_deletion' ? '[tv.playz.id Data Deletion]' : '[tv.playz.id Support]';
  const subject = `${prefix} Message from ${email}`;
  const textBody = `New ${topic === 'data_deletion' ? 'data deletion' : 'support'} message from Screen Time Control (tv.playz.id)\n\nFrom: ${email}\nTopic: ${topic}\nID: ${id}\n\nMessage:\n${message}\n`;
  return sendEmail({ to: CONTACT_FORWARD_EMAIL, replyTo: email, subject, text: textBody });
}

app.post('/api/contact', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const message = String(req.body?.message || '').trim();
  const topic = req.body?.topic === 'data_deletion' ? 'data_deletion' : 'support';
  const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 160) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }
  if (!message || message.length < 5 || message.length > 4000) {
    return res.status(400).json({ error: 'Please enter a message (at least 5 characters).' });
  }

  if (ip && !await checkRateLimit(`contact:${ip}`, 1, 15_000)) {
    return res.status(429).json({ error: 'Please wait a few seconds before sending another message.' });
  }

  const now = Date.now();
  const id = generateId('msg_');
  let forwarded = 0;

  try {
    const sent = await forwardContactEmail({ email, message, id, topic });
    forwarded = sent ? 1 : 0;
  } catch (err) {
    console.error('[contact] Email forward failed:', err?.message || err);
  }

  await db.prepare(`
    INSERT INTO contact_messages (id, email, message, ip, forwarded, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, email, message, ip, forwarded, now);

  res.status(201).json({
    ok: true,
    id,
    forwarded: Boolean(forwarded)
  });
});

// ══════════════════════════════════════════════════════════════
// 💳 Dummy Payment Gateway Checkout (ready for real gateway)
// ══════════════════════════════════════════════════════════════
const PLAN_CATALOG = {
  lifetime: { plan: 'lifetime', cycle: 'once', amountIdr: 199000, durationMs: null }
};

app.post('/api/billing/checkout', requireAuth, async (req, res) => {
  const demoEnabled = process.env.ENABLE_DEMO_BILLING === 'true' || await getSetting('enable_demo_billing', 'false') === 'true';
  if (!demoEnabled) {
    return res.status(503).json({ error: 'Live payment gateway is not enabled yet.' });
  }
  const householdSlug = String(req.body?.householdSlug || '').trim();
  const planKey = String(req.body?.planKey || '').trim();
  const paymentMethod = String(req.body?.paymentMethod || 'qris').trim().slice(0, 40);

  const spec = PLAN_CATALOG[planKey];
  if (!spec) {
    return res.status(400).json({ error: 'Invalid plan selected' });
  }
  const amountIdr = planKey === 'lifetime'
    ? (Number(await getSetting('lifetime_price_idr', String(spec.amountIdr))) || spec.amountIdr)
    : spec.amountIdr;

  const household = await getUserHouseholdBySlug(householdSlug, req.user.uid);
  if (!household || household.role !== 'owner') {
    return res.status(403).json({ error: 'Only the household owner can upgrade the plan' });
  }

  const now = Date.now();
  const orderId = generateId('ord_');
  const expiresAt = spec.durationMs ? now + spec.durationMs : null;

  await runInTransaction(async (tx) => {
    await db.prepare(`
      INSERT INTO billing_orders (id, household_id, uid, plan, cycle, payment_method, amount_idr, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'paid_demo', ?)
    `).run(orderId, household.id, req.user.uid, spec.plan, spec.cycle, paymentMethod, amountIdr, now);

    await db.prepare(`
      UPDATE households SET plan = ?, plan_expires_at = ? WHERE id = ?
    `).run(spec.plan, expiresAt, household.id);
  });

  res.status(201).json({
    ok: true,
    demo: true,
    orderId,
    plan: spec.plan,
    cycle: spec.cycle,
    amountIdr,
    expiresAt
  });
});

// ══════════════════════════════════════════════════════════════
// 🛡️ Maximum-Security Admin Console API (hafid.setiawan@gmail.com only)
// ══════════════════════════════════════════════════════════════
app.get('/api/admin/overview', requireAuth, requireAdmin, async (req, res) => {
  const onlineClientUids = new Set();
  for (const sockets of clientConnections.values()) {
    for (const s of sockets) {
      if (s.uid) onlineClientUids.add(s.uid);
    }
  }

  const users = (await db.prepare(`
    SELECT u.uid, u.email, u.name, u.picture, u.created_at, u.last_login_at, u.last_seen_at,
           u.login_count, u.total_session_seconds, u.is_disabled, u.tokens_valid_after,
           (SELECT COUNT(*) FROM household_members hm WHERE hm.uid = u.uid) AS household_count
    FROM users u
    ORDER BY COALESCE(u.last_seen_at, u.created_at) DESC
    LIMIT 200
  `).all()).map((u) => ({
    ...u,
    isOnlineNow: onlineClientUids.has(u.uid)
  }));

  const households = await db.prepare(`
    SELECT h.id, h.slug, h.name, h.plan, h.created_at, u.email AS owner_email,
           (SELECT COUNT(*) FROM household_members hm WHERE hm.household_id = h.id) AS member_count,
           (SELECT COUNT(*) FROM tvs t WHERE t.household_id = h.id) AS tv_count
    FROM households h
    LEFT JOIN users u ON u.uid = h.owner_uid
    ORDER BY h.created_at DESC
    LIMIT 200
  `).all();

  const devices = (await db.prepare(`
    SELECT t.id, t.name, t.device_type, t.is_online, t.is_locked, t.is_paused, t.last_seen_at, t.app_version,
           h.name AS household_name, h.slug AS household_slug
    FROM tvs t
    JOIN households h ON h.id = t.household_id
    ORDER BY COALESCE(t.last_seen_at, t.created_at) DESC
    LIMIT 300
  `).all()).map((d) => {
    const liveSockets = tvConnections.get(d.id);
    return {
      ...d,
      liveWsConnected: Boolean(liveSockets && liveSockets.size > 0)
    };
  });

  const contacts = await db.prepare(`
    SELECT id, email, message, forwarded, created_at
    FROM contact_messages
    ORDER BY created_at DESC
    LIMIT 50
  `).all();

  const auditLogs = await db.prepare(`
    SELECT id, admin_email, action, target, details, ip, created_at
    FROM admin_audit_logs
    ORDER BY created_at DESC
    LIMIT 80
  `).all();

  const onlineDevicesCount = devices.filter((d) => d.liveWsConnected || d.is_online).length;
  const tvCount = devices.filter((d) => d.device_type !== 'phone').length;
  const phoneCount = devices.filter((d) => d.device_type === 'phone').length;

  res.json({
    kpis: {
      totalUsers: users.length,
      onlineUsersNow: onlineClientUids.size,
      totalHouseholds: households.length,
      lifetimeHouseholds: households.filter((h) => h.plan === 'lifetime').length,
      totalDevices: devices.length,
      onlineDevicesNow: onlineDevicesCount,
      tvCount,
      phoneCount,
      totalContacts: contacts.length
    },
    settings: {
      lifetimePriceIdr: Number(await getSetting('lifetime_price_idr', '199000')) || 199000,
      lifetimePriceUsd: await getSetting('lifetime_price_usd', '19.99'),
      enableDemoBilling: await getSetting('enable_demo_billing', process.env.ENABLE_DEMO_BILLING === 'true' ? 'true' : 'false') === 'true',
      maintenanceMode: await getSetting('maintenance_mode', 'false') === 'true'
    },
    users,
    households,
    devices,
    contacts,
    auditLogs
  });
});

app.post('/api/admin/settings', requireAuth, requireAdmin, async (req, res) => {
  const priceIdr = Math.max(0, Math.min(100_000_000, Math.round(Number(req.body?.lifetimePriceIdr ?? 199000))));
  const priceUsd = String(req.body?.lifetimePriceUsd ?? '19.99').trim().slice(0, 16);
  const enableDemo = Boolean(req.body?.enableDemoBilling);
  const maintenance = Boolean(req.body?.maintenanceMode);

  await setSetting('lifetime_price_idr', String(priceIdr));
  await setSetting('lifetime_price_usd', priceUsd);
  await setSetting('enable_demo_billing', enableDemo ? 'true' : 'false');
  await setSetting('maintenance_mode', maintenance ? 'true' : 'false');

  await recordAdminAudit({
    adminEmail: req.user.email,
    action: 'update_settings',
    target: 'app_settings',
    details: `priceIdr=${priceIdr}, priceUsd=${priceUsd}, demo=${enableDemo}, maintenance=${maintenance}`,
    ip: getClientIp(req)
  });

  res.json({ ok: true });
});

app.post('/api/admin/users/:uid/revoke-session', requireAuth, requireAdmin, async (req, res) => {
  const targetUid = String(req.params.uid || '');
  const now = Date.now();
  const info = await db.prepare('UPDATE users SET tokens_valid_after = ? WHERE uid = ?').run(now, targetUid);
  if (info.changes === 0) return res.status(404).json({ error: 'User not found' });

  for (const sockets of clientConnections.values()) {
    for (const s of sockets) {
      if (s.uid === targetUid) s.close(4001, 'Session revoked by admin');
    }
  }

  await recordAdminAudit({
    adminEmail: req.user.email,
    action: 'revoke_user_session',
    target: targetUid,
    ip: getClientIp(req)
  });
  res.json({ ok: true });
});

app.post('/api/admin/users/:uid/toggle-disable', requireAuth, requireAdmin, async (req, res) => {
  const targetUid = String(req.params.uid || '');
  if (targetUid === req.user.uid) {
    return res.status(400).json({ error: 'Cannot disable your own admin account' });
  }
  const user = await db.prepare('SELECT uid, is_disabled FROM users WHERE uid = ?').get(targetUid);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const nextVal = user.is_disabled ? 0 : 1;
  await db.prepare('UPDATE users SET is_disabled = ?, tokens_valid_after = ? WHERE uid = ?')
    .run(nextVal, nextVal ? Date.now() : 0, targetUid);

  if (nextVal) {
    for (const sockets of clientConnections.values()) {
      for (const s of sockets) {
        if (s.uid === targetUid) s.close(4003, 'Account disabled');
      }
    }
  }

  await recordAdminAudit({
    adminEmail: req.user.email,
    action: nextVal ? 'disable_user' : 'enable_user',
    target: targetUid,
    ip: getClientIp(req)
  });
  res.json({ ok: true, isDisabled: Boolean(nextVal) });
});

app.post('/api/admin/households/:id/plan', requireAuth, requireAdmin, async (req, res) => {
  const plan = req.body?.plan === 'lifetime' ? 'lifetime' : 'free';
  const info = await db.prepare('UPDATE households SET plan = ?, plan_expires_at = NULL WHERE id = ?')
    .run(plan, req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Household not found' });

  await recordAdminAudit({
    adminEmail: req.user.email,
    action: 'set_household_plan',
    target: req.params.id,
    details: `plan=${plan}`,
    ip: getClientIp(req)
  });
  res.json({ ok: true, plan });
});

// ── Static Web App & Separated Landing / App Routes ──
app.get('/', async (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  if (req.query.pair) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    return res.sendFile(path.join(PUBLIC_DIR, 'app.html'));
  }
  res.sendFile(path.join(PUBLIC_DIR, 'landing.html'));
});
app.get('/app', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.sendFile(path.join(PUBLIC_DIR, 'app.html'));
});
app.get('/admin', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.sendFile(path.join(PUBLIC_DIR, 'admin.html'));
});
app.get('/android-tv-parental-control', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.sendFile(path.join(PUBLIC_DIR, 'android-tv-parental-control.html'));
});
app.get('/kids-phone-screen-time', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.sendFile(path.join(PUBLIC_DIR, 'kids-phone-screen-time.html'));
});
app.get('/privacy-policy', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.sendFile(path.join(PUBLIC_DIR, 'privacy-policy.html'));
});
app.get('/terms-of-service', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.sendFile(path.join(PUBLIC_DIR, 'terms-of-service.html'));
});
app.use(express.static(PUBLIC_DIR, {
  setHeaders: (res, filePath) => {
    if (/\.(svg|png|jpg|jpeg|webp|css|js|webmanifest)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=3600');
    } else {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    }
  }
}));
app.get('*', async (req, res, next) => {
  if (req.path.startsWith('/api/') || req.path.startsWith('/ws/')) {
    return next();
  }
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.sendFile(path.join(PUBLIC_DIR, 'app.html'));
});

// ══════════════════════════════════════════════════════════════
// 🔌 WebSocket Server (/ws/tv and /ws/client)
// ══════════════════════════════════════════════════════════════
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

// Short-lived single-use WebSocket tickets stored in Redis so Firebase ID tokens are never logged in WS URLs
app.post('/api/ws-ticket', requireAuth, async (req, res) => {
  const ticket = await createWsTicket(JSON.stringify(req.user), 30);
  res.json({ ticket });
});

function isAllowedWsOrigin(origin) {
  if (!origin) return true;
  return origin === PUBLIC_BASE_URL || origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:');
}

server.on('upgrade', async (request, socket, head) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);

    if (url.pathname === '/ws/tv') {
      const token = url.searchParams.get('token') || request.headers['x-device-token'] || '';
      const tv = await db.prepare('SELECT * FROM tvs WHERE device_token = ?').get(String(token));
      if (!tv) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      wss.handleUpgrade(request, socket, head, async (ws) => {
        ws.role = 'tv';
        ws.tvId = tv.id;
        ws.householdId = tv.household_id;
        ws.isAlive = true;

        if (!tvConnections.has(tv.id)) tvConnections.set(tv.id, new Set());
        tvConnections.get(tv.id).add(ws);

        await db.prepare('UPDATE tvs SET is_online = 1, last_seen_at = ? WHERE id = ?').run(Date.now(), tv.id);
        await broadcastTvState(tv.id);

        ws.on('pong', () => { ws.isAlive = true; });
        ws.on('message', async (raw) => {
          try {
            const msg = JSON.parse(raw.toString());
            if (msg.type === 'heartbeat' || msg.type === 'ack') {
              const now = Date.now();
              const isAwake = msg.isAwake !== undefined ? (msg.isAwake ? 1 : 0) : undefined;
              const enforcementMode = msg.enforcementMode ? String(msg.enforcementMode).slice(0, 32) : undefined;
              const prevWrite = lastSeenWriteAt.get(tv.id) || 0;
              const stateChanged =
                (isAwake !== undefined && isAwake !== ws.lastAwake) ||
                (enforcementMode !== undefined && enforcementMode !== ws.lastMode);

              if (stateChanged || now - prevWrite >= LAST_SEEN_DEBOUNCE_MS) {
                if (isAwake !== undefined) ws.lastAwake = isAwake;
                if (enforcementMode !== undefined) ws.lastMode = enforcementMode;
                lastSeenWriteAt.set(tv.id, now);
                await db.prepare(`
                  UPDATE tvs
                  SET is_online = 1,
                      is_awake = COALESCE(?, is_awake),
                      enforcement_mode = COALESCE(?, enforcement_mode),
                      last_seen_at = ?
                  WHERE id = ?
                `).run(isAwake ?? null, enforcementMode ?? null, now, tv.id);
                if (isAwake === 0) {
                  await freezeActiveTimer(tv.id, now);
                } else if (isAwake === 1) {
                  await resumeAutoPausedTimer(tv.id, now);
                }
                if (stateChanged) {
                  await broadcastTvState(tv.id);
                }
              }
            }
          } catch {}
        });

        ws.on('close', async () => {
          const set = tvConnections.get(tv.id);
          if (set) {
            set.delete(ws);
            if (set.size === 0) {
              tvConnections.delete(tv.id);
              const now = Date.now();
              await freezeActiveTimer(tv.id, now);
              await db.prepare('UPDATE tvs SET is_online = 0, last_seen_at = ? WHERE id = ?').run(now, tv.id);
              await broadcastTvState(tv.id);
            }
          }
        });
      });
      return;
    }

    if (url.pathname === '/ws/client') {
      if (!isAllowedWsOrigin(request.headers.origin)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      const ticket = url.searchParams.get('ticket') || '';
      const token = url.searchParams.get('token') || '';
      const slug = url.searchParams.get('household') || '';
      let user;
      if (ticket) {
        const rawUser = await consumeWsTicket(ticket);
        if (!rawUser) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        user = JSON.parse(rawUser);
      } else {
        user = await verifyFirebaseToken(token);
      }
      await upsertUserAndAcceptEmailInvites(user);
      const household = await getUserHouseholdBySlug(slug, user.uid);
      if (!household) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }

      wss.handleUpgrade(request, socket, head, async (ws) => {
        ws.role = 'client';
        ws.uid = user.uid;
        ws.connectedAt = Date.now();
        ws.householdId = household.id;
        ws.isAlive = true;

        if (!clientConnections.has(household.id)) clientConnections.set(household.id, new Set());
        clientConnections.get(household.id).add(ws);

        const tvs = await Promise.all((await db.prepare('SELECT * FROM tvs WHERE household_id = ? ORDER BY created_at ASC')
          .all(household.id))
          .map((r) => computeLiveTvState(r)));
        sendJson(ws, { type: 'tv_list', tvs });

        ws.on('pong', () => { ws.isAlive = true; });
        ws.on('close', async () => {
          const durationSec = Math.max(0, Math.floor((Date.now() - (ws.connectedAt || Date.now())) / 1000));
          if (durationSec > 0 && ws.uid) {
            try {
              await db.prepare('UPDATE users SET total_session_seconds = total_session_seconds + ?, last_seen_at = ? WHERE uid = ?')
                .run(durationSec, Date.now(), ws.uid);
            } catch {}
          }
          const set = clientConnections.get(household.id);
          if (set) {
            set.delete(ws);
            if (set.size === 0) clientConnections.delete(household.id);
          }
        });
      });
      return;
    }

    socket.destroy();
  } catch {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
  }
});

// 1-second timer transition loop: auto-lock TVs whose countdown just reached 0
setInterval(async () => {
  const now = Date.now();
  try {
    const expired = await db.prepare(`
      SELECT id FROM tvs
      WHERE is_locked = 0 AND is_paused = 0 AND timer_ends_at IS NOT NULL AND timer_ends_at <= ?
    `).all(now);

    for (const row of expired) {
      await db.prepare(`
        UPDATE tvs
        SET is_locked = 1, is_paused = 0, remaining_seconds = 0, timer_ends_at = NULL
        WHERE id = ?
      `).run(row.id);
      await broadcastTvState(row.id);
    }
  } catch {}
}, 1000).unref();

// Daily scheduled reset & bedtime check every 30s
setInterval(async () => {
  const now = Date.now();
  try {
    await applyDailyResets(now);
    await applyBedtimeChecks(now);
  } catch {}
}, 30_000).unref();

// WebSocket keepalive ping every 25s
setInterval(() => {
  for (const set of [...tvConnections.values(), ...clientConnections.values()]) {
    for (const ws of set) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }
}, 25000).unref();

// Hourly cleanup of expired pairing codes and invites
setInterval(async () => {
  const now = Date.now();
  try {
    await db.prepare('DELETE FROM pairing_codes WHERE expires_at < ?').run(now);
    await db.prepare('DELETE FROM household_invites WHERE expires_at < ?').run(now);
    await pruneExpiredLogs(null, now);
  } catch {}
}, 3_600_000).unref();

if (process.env.NODE_ENV !== 'test') {
  server.listen(PORT, () => {
    console.log(`[tv-screen-time] Listening on :${PORT}`);
  });

  const shutdown = (signal) => {
    console.log(`[tv-screen-time] Received ${signal}, shutting down gracefully...`);
    server.close(async () => {
      await Promise.allSettled([db.close(), closeRedis()]);
      process.exit(0);
    });
    setTimeout(async () => {
      await Promise.allSettled([db.close(), closeRedis()]);
      process.exit(0);
    }, 5000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

export { app, server, db, closeRedis, applyDailyResets, applyBedtimeChecks };
