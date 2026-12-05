import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DATA_DIR = process.env.DATA_DIR || path.resolve(process.cwd(), 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = path.join(DATA_DIR, 'screentime.db');
export const db = new DatabaseSync(DB_PATH);

db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

export function runInTransaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw err;
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    uid TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    name TEXT,
    picture TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS households (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    owner_uid TEXT NOT NULL,
    plan TEXT NOT NULL DEFAULT 'free',
    plan_expires_at INTEGER,
    parent_pin TEXT,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (owner_uid) REFERENCES users(uid)
  );

  CREATE TABLE IF NOT EXISTS household_members (
    household_id TEXT NOT NULL,
    uid TEXT NOT NULL,
    email TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    joined_at INTEGER NOT NULL,
    PRIMARY KEY (household_id, uid),
    FOREIGN KEY (household_id) REFERENCES households(id) ON DELETE CASCADE,
    FOREIGN KEY (uid) REFERENCES users(uid) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS household_invites (
    token TEXT PRIMARY KEY,
    household_id TEXT NOT NULL,
    invited_email TEXT,
    created_by_uid TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY (household_id) REFERENCES households(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS tvs (
    id TEXT PRIMARY KEY,
    household_id TEXT NOT NULL,
    name TEXT NOT NULL,
    device_type TEXT NOT NULL DEFAULT 'tv',
    device_token TEXT NOT NULL UNIQUE,
    is_online INTEGER NOT NULL DEFAULT 0,
    is_awake INTEGER NOT NULL DEFAULT 1,
    is_locked INTEGER NOT NULL DEFAULT 0,
    is_paused INTEGER NOT NULL DEFAULT 0,
    remaining_seconds INTEGER NOT NULL DEFAULT 0,
    timer_ends_at INTEGER,
    last_seen_at INTEGER,
    app_version TEXT,
    enforcement_mode TEXT DEFAULT 'overlay',
    last_screenshot_data TEXT,
    last_screenshot_at INTEGER,
    daily_limit_minutes INTEGER,
    weekend_limit_minutes INTEGER,
    daily_reset_hour INTEGER NOT NULL DEFAULT 6,
    tz_offset_minutes INTEGER NOT NULL DEFAULT 420,
    last_daily_reset_key TEXT,
    bedtime_enabled INTEGER NOT NULL DEFAULT 0,
    bedtime_start_hour INTEGER NOT NULL DEFAULT 21,
    bedtime_end_hour INTEGER NOT NULL DEFAULT 6,
    bedtime_active INTEGER NOT NULL DEFAULT 0,
    last_bedtime_key TEXT,
    blocked_apps_json TEXT NOT NULL DEFAULT '[]',
    app_limits_json TEXT NOT NULL DEFAULT '{}',
    guard_settings_apps INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (household_id) REFERENCES households(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS pairing_codes (
    code TEXT PRIMARY KEY,
    pair_secret TEXT,
    device_type TEXT NOT NULL DEFAULT 'tv',
    device_token TEXT,
    tv_id TEXT,
    household_id TEXT,
    tv_name TEXT,
    paired_at INTEGER,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS contact_messages (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    message TEXT NOT NULL,
    ip TEXT,
    forwarded INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS billing_orders (
    id TEXT PRIMARY KEY,
    household_id TEXT NOT NULL,
    uid TEXT NOT NULL,
    plan TEXT NOT NULL,
    cycle TEXT NOT NULL,
    payment_method TEXT NOT NULL,
    amount_idr INTEGER NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (household_id) REFERENCES households(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_tvs_household ON tvs(household_id);
  CREATE INDEX IF NOT EXISTS idx_tvs_active_timer ON tvs(is_locked, is_paused, timer_ends_at);
  CREATE INDEX IF NOT EXISTS idx_members_uid ON household_members(uid);
  CREATE INDEX IF NOT EXISTS idx_invites_email ON household_invites(invited_email);
  CREATE INDEX IF NOT EXISTS idx_pairing_expires ON pairing_codes(expires_at);

  CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS admin_audit_logs (
    id TEXT PRIMARY KEY,
    admin_email TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT,
    details TEXT,
    ip TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS device_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tv_id TEXT NOT NULL,
    household_id TEXT NOT NULL,
    actor_name TEXT NOT NULL,
    action TEXT NOT NULL,
    detail TEXT,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (tv_id) REFERENCES tvs(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_device_logs_tv ON device_logs(tv_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS device_app_usage (
    tv_id TEXT NOT NULL,
    usage_date TEXT NOT NULL,
    package_name TEXT NOT NULL,
    app_name TEXT NOT NULL,
    seconds_used INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (tv_id, usage_date, package_name),
    FOREIGN KEY (tv_id) REFERENCES tvs(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_device_app_usage_tv_date ON device_app_usage(tv_id, usage_date DESC);
`);

// Safe additive migrations for existing SQLite databases
try { db.exec('ALTER TABLE tvs ADD COLUMN last_screenshot_data TEXT'); } catch {}
try { db.exec('ALTER TABLE tvs ADD COLUMN last_screenshot_at INTEGER'); } catch {}
try { db.exec("ALTER TABLE tvs ADD COLUMN device_type TEXT NOT NULL DEFAULT 'tv'"); } catch {}
try { db.exec("ALTER TABLE pairing_codes ADD COLUMN device_type TEXT NOT NULL DEFAULT 'tv'"); } catch {}
try { db.exec("ALTER TABLE households ADD COLUMN plan TEXT NOT NULL DEFAULT 'free'"); } catch {}
try { db.exec("ALTER TABLE households ADD COLUMN plan_expires_at INTEGER"); } catch {}
try { db.exec("ALTER TABLE households ADD COLUMN parent_pin TEXT"); } catch {}
try { db.exec("ALTER TABLE tvs ADD COLUMN daily_limit_minutes INTEGER"); } catch {}
try { db.exec("ALTER TABLE tvs ADD COLUMN weekend_limit_minutes INTEGER"); } catch {}
try { db.exec("ALTER TABLE tvs ADD COLUMN daily_reset_hour INTEGER NOT NULL DEFAULT 6"); } catch {}
try { db.exec("ALTER TABLE tvs ADD COLUMN tz_offset_minutes INTEGER NOT NULL DEFAULT 420"); } catch {}
try { db.exec("ALTER TABLE tvs ADD COLUMN last_daily_reset_key TEXT"); } catch {}
try { db.exec("ALTER TABLE tvs ADD COLUMN bedtime_enabled INTEGER NOT NULL DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE tvs ADD COLUMN bedtime_start_hour INTEGER NOT NULL DEFAULT 21"); } catch {}
try { db.exec("ALTER TABLE tvs ADD COLUMN bedtime_end_hour INTEGER NOT NULL DEFAULT 6"); } catch {}
try { db.exec("ALTER TABLE tvs ADD COLUMN bedtime_active INTEGER NOT NULL DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE tvs ADD COLUMN last_bedtime_key TEXT"); } catch {}
try { db.exec("ALTER TABLE tvs ADD COLUMN blocked_apps_json TEXT NOT NULL DEFAULT '[]'"); } catch {}
try { db.exec("ALTER TABLE tvs ADD COLUMN app_limits_json TEXT NOT NULL DEFAULT '{}'"); } catch {}
try { db.exec("ALTER TABLE tvs ADD COLUMN guard_settings_apps INTEGER NOT NULL DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE tvs ADD COLUMN is_muted INTEGER NOT NULL DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE tvs ADD COLUMN auto_paused INTEGER NOT NULL DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE pairing_codes ADD COLUMN pair_secret TEXT"); } catch {}
try { db.exec("ALTER TABLE users ADD COLUMN last_login_at INTEGER"); } catch {}
try { db.exec("ALTER TABLE users ADD COLUMN last_seen_at INTEGER"); } catch {}
try { db.exec("ALTER TABLE users ADD COLUMN login_count INTEGER NOT NULL DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE users ADD COLUMN total_session_seconds INTEGER NOT NULL DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE users ADD COLUMN tokens_valid_after INTEGER NOT NULL DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE users ADD COLUMN is_disabled INTEGER NOT NULL DEFAULT 0"); } catch {}

export function getSetting(key, fallback = '') {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setSetting(key, value) {
  db.prepare(`
    INSERT INTO app_settings (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, String(value), Date.now());
}

export function recordAdminAudit({ adminEmail, action, target = '', details = '', ip = '' }) {
  try {
    db.prepare(`
      INSERT INTO admin_audit_logs (id, admin_email, action, target, details, ip, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(generateId('aud_'), String(adminEmail || ''), String(action), String(target || ''), String(details || ''), String(ip || ''), Date.now());
  } catch {}
}

export function generateRandomPin() {
  const weak = new Set(['0000', '1111', '2222', '3333', '4444', '5555', '6666', '7777', '8888', '9999', '1234', '4321']);
  while (true) {
    const pin = String(crypto.randomInt(1000, 10000));
    if (!weak.has(pin)) return pin;
  }
}

// Upgrade any legacy households that still have NULL/empty or insecure default '1234' PIN
const insecureHouseholds = db.prepare("SELECT id FROM households WHERE parent_pin IS NULL OR parent_pin = '' OR parent_pin = '1234'").all();
for (const hh of insecureHouseholds) {
  db.prepare('UPDATE households SET parent_pin = ? WHERE id = ?').run(generateRandomPin(), hh.id);
}

export function generateId(prefix = '') {
  return prefix + crypto.randomBytes(8).toString('hex');
}

export function generateDeviceToken() {
  return 'tv_' + crypto.randomBytes(24).toString('hex');
}

export function generateInviteToken() {
  return crypto.randomBytes(12).toString('base64url');
}

export function generateSixDigitCode() {
  let code = '';
  for (let attempt = 0; attempt < 20; attempt++) {
    const candidate = String(crypto.randomInt(100000, 1000000));
    const existing = db.prepare('SELECT code, expires_at FROM pairing_codes WHERE code = ?').get(candidate);
    if (!existing || existing.expires_at < Date.now()) {
      code = candidate;
      break;
    }
  }
  return code || String(crypto.randomInt(100000, 1000000));
}

export function slugify(input) {
  const base = String(input || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  return base || 'home-' + crypto.randomBytes(3).toString('hex');
}
