import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const { Pool, types } = pg;

// Return PostgreSQL BIGINT (OID 20) as JS Number so timestamps and COUNT(*) match numeric expectations
types.setTypeParser(20, (val) => (val === null ? null : Number(val)));

const DATABASE_URL =
  process.env.DATABASE_URL ||
  'postgresql://postgres:postgres@127.0.0.1:5432/screentime';

export const pool = new Pool({
  connectionString: DATABASE_URL,
  max: Number(process.env.PG_POOL_MAX || 20),
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000
});

function convertPlaceholders(sql) {
  let idx = 0;
  return sql.replace(/\?/g, () => `$${++idx}`);
}

export const db = {
  async query(sql, params = []) {
    return pool.query(sql, params);
  },
  async get(sql, params = []) {
    const res = await pool.query(sql, params);
    return res.rows[0] || null;
  },
  async all(sql, params = []) {
    const res = await pool.query(sql, params);
    return res.rows;
  },
  async run(sql, params = []) {
    const res = await pool.query(sql, params);
    return { rowCount: res.rowCount || 0, rows: res.rows };
  },
  prepare(sql) {
    const pgSql = convertPlaceholders(sql);
    return {
      async get(...params) {
        const res = await pool.query(pgSql, params);
        return res.rows[0] || null;
      },
      async all(...params) {
        const res = await pool.query(pgSql, params);
        return res.rows;
      },
      async run(...params) {
        const res = await pool.query(pgSql, params);
        return { changes: res.rowCount || 0, rows: res.rows };
      }
    };
  },
  async close() {
    await pool.end();
  }
};

export async function runInTransaction(fn) {
  const client = await pool.connect();
  const tx = {
    async query(sql, params = []) {
      return client.query(sql, params);
    },
    async get(sql, params = []) {
      const res = await client.query(sql, params);
      return res.rows[0] || null;
    },
    async all(sql, params = []) {
      const res = await client.query(sql, params);
      return res.rows;
    },
    async run(sql, params = []) {
      const res = await client.query(sql, params);
      return { rowCount: res.rowCount || 0, rows: res.rows };
    }
  };
  await client.query('BEGIN');
  try {
    const result = await fn(tx);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {}
    throw err;
  } finally {
    client.release();
  }
}

async function createSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      uid TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      name TEXT,
      picture TEXT,
      created_at BIGINT NOT NULL,
      last_login_at BIGINT,
      last_seen_at BIGINT,
      login_count INTEGER NOT NULL DEFAULT 0,
      total_session_seconds INTEGER NOT NULL DEFAULT 0,
      tokens_valid_after BIGINT NOT NULL DEFAULT 0,
      is_disabled INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS households (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      owner_uid TEXT NOT NULL REFERENCES users(uid),
      plan TEXT NOT NULL DEFAULT 'free',
      plan_expires_at BIGINT,
      parent_pin TEXT,
      created_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS household_members (
      household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
      uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
      email TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      joined_at BIGINT NOT NULL,
      PRIMARY KEY (household_id, uid)
    );

    CREATE TABLE IF NOT EXISTS household_invites (
      token TEXT PRIMARY KEY,
      household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
      invited_email TEXT,
      created_by_uid TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      expires_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tvs (
      id TEXT PRIMARY KEY,
      household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      device_type TEXT NOT NULL DEFAULT 'tv',
      device_token TEXT NOT NULL UNIQUE,
      is_online INTEGER NOT NULL DEFAULT 0,
      is_awake INTEGER NOT NULL DEFAULT 1,
      is_locked INTEGER NOT NULL DEFAULT 0,
      is_paused INTEGER NOT NULL DEFAULT 0,
      is_muted INTEGER NOT NULL DEFAULT 0,
      auto_paused INTEGER NOT NULL DEFAULT 0,
      remaining_seconds INTEGER NOT NULL DEFAULT 0,
      timer_ends_at BIGINT,
      last_seen_at BIGINT,
      app_version TEXT,
      enforcement_mode TEXT DEFAULT 'overlay',
      last_screenshot_data TEXT,
      last_screenshot_at BIGINT,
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
      created_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pairing_codes (
      code TEXT PRIMARY KEY,
      pair_secret TEXT,
      device_type TEXT NOT NULL DEFAULT 'tv',
      device_token TEXT,
      tv_id TEXT,
      household_id TEXT,
      tv_name TEXT,
      paired_at BIGINT,
      expires_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS contact_messages (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      message TEXT NOT NULL,
      ip TEXT,
      forwarded INTEGER NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS billing_orders (
      id TEXT PRIMARY KEY,
      household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
      uid TEXT NOT NULL,
      plan TEXT NOT NULL,
      cycle TEXT NOT NULL,
      payment_method TEXT NOT NULL,
      amount_idr INTEGER NOT NULL,
      status TEXT NOT NULL,
      created_at BIGINT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_tvs_household ON tvs(household_id);
    CREATE INDEX IF NOT EXISTS idx_tvs_active_timer ON tvs(is_locked, is_paused, timer_ends_at);
    CREATE INDEX IF NOT EXISTS idx_members_uid ON household_members(uid);
    CREATE INDEX IF NOT EXISTS idx_invites_email ON household_invites(invited_email);
    CREATE INDEX IF NOT EXISTS idx_pairing_expires ON pairing_codes(expires_at);

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS admin_audit_logs (
      id TEXT PRIMARY KEY,
      admin_email TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT,
      details TEXT,
      ip TEXT,
      created_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS device_logs (
      id BIGSERIAL PRIMARY KEY,
      tv_id TEXT NOT NULL REFERENCES tvs(id) ON DELETE CASCADE,
      household_id TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      action TEXT NOT NULL,
      detail TEXT,
      created_at BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_device_logs_tv ON device_logs(tv_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS device_app_usage (
      tv_id TEXT NOT NULL REFERENCES tvs(id) ON DELETE CASCADE,
      usage_date TEXT NOT NULL,
      package_name TEXT NOT NULL,
      app_name TEXT NOT NULL,
      seconds_used INTEGER NOT NULL DEFAULT 0,
      updated_at BIGINT NOT NULL,
      PRIMARY KEY (tv_id, usage_date, package_name)
    );
    CREATE INDEX IF NOT EXISTS idx_device_app_usage_tv_date ON device_app_usage(tv_id, usage_date DESC);
  `);
}

async function migrateFromSqliteIfNeeded() {
  const dataDir = process.env.DATA_DIR || path.resolve(process.cwd(), 'data');
  const sqlitePath = path.join(dataDir, 'screentime.db');
  if (!fs.existsSync(sqlitePath)) return;

  const already = await db.get("SELECT value FROM app_settings WHERE key = 'sqlite_migrated'");
  if (already?.value === '1') return;

  const existingUsers = await db.get('SELECT COUNT(*) AS c FROM users');
  if ((existingUsers?.c || 0) > 0) return;

  let sqlite;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    sqlite = new DatabaseSync(sqlitePath, { open: true, readOnly: true });
  } catch (err) {
    console.warn('[db] Could not open legacy screentime.db for migration:', err?.message || err);
    return;
  }

  const tablesInOrder = [
    'users',
    'households',
    'household_members',
    'household_invites',
    'tvs',
    'pairing_codes',
    'contact_messages',
    'billing_orders',
    'app_settings',
    'admin_audit_logs',
    'device_logs',
    'device_app_usage'
  ];

  console.log(`[db] Migrating legacy SQLite data from ${sqlitePath} into PostgreSQL...`);
  try {
    await runInTransaction(async (tx) => {
      for (const table of tablesInOrder) {
        const exists = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table);
        if (!exists) continue;
        const rows = sqlite.prepare(`SELECT * FROM ${table}`).all();
        if (!rows.length) continue;
        const pgColsRes = await tx.all(
          'SELECT column_name FROM information_schema.columns WHERE table_name = $1',
          [table]
        );
        const pgColSet = new Set(pgColsRes.map((r) => r.column_name));
        for (const row of rows) {
          const cols = Object.keys(row).filter((c) => pgColSet.has(c));
          if (!cols.length) continue;
          const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
          const values = cols.map((c) => row[c]);
          await tx.run(
            `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`,
            values
          );
        }
      }
      await tx.run(`
        SELECT setval(
          pg_get_serial_sequence('device_logs', 'id'),
          GREATEST(COALESCE((SELECT MAX(id) FROM device_logs), 1), 1)
        )
      `);
      await tx.run(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('sqlite_migrated', '1', $1)
         ON CONFLICT (key) DO UPDATE SET value = '1', updated_at = EXCLUDED.updated_at`,
        [Date.now()]
      );
    });
    console.log('[db] Legacy SQLite migration complete.');
  } finally {
    try {
      sqlite.close();
    } catch {}
  }
}

export async function initDb() {
  let lastErr;
  for (let attempt = 1; attempt <= 15; attempt++) {
    try {
      await createSchema();
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (attempt < 15) {
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }
  if (lastErr) throw lastErr;
  await migrateFromSqliteIfNeeded();

  // Upgrade any legacy households that still have NULL/empty or insecure default '1234' PIN
  const insecureHouseholds = await db.all(
    "SELECT id FROM households WHERE parent_pin IS NULL OR parent_pin = '' OR parent_pin = '1234'"
  );
  for (const hh of insecureHouseholds) {
    await db.run('UPDATE households SET parent_pin = $1 WHERE id = $2', [generateRandomPin(), hh.id]);
  }
}

export async function getSetting(key, fallback = '') {
  const row = await db.get('SELECT value FROM app_settings WHERE key = $1', [key]);
  return row ? row.value : fallback;
}

export async function setSetting(key, value) {
  await db.run(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES ($1, $2, $3)
     ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [key, String(value), Date.now()]
  );
}

export async function recordAdminAudit({ adminEmail, action, target = '', details = '', ip = '' }) {
  try {
    await db.run(
      `INSERT INTO admin_audit_logs (id, admin_email, action, target, details, ip, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        generateId('aud_'),
        String(adminEmail || ''),
        String(action),
        String(target || ''),
        String(details || ''),
        String(ip || ''),
        Date.now()
      ]
    );
  } catch {}
}

export function generateRandomPin() {
  const weak = new Set(['0000', '1111', '2222', '3333', '4444', '5555', '6666', '7777', '8888', '9999', '1234', '4321']);
  while (true) {
    const pin = String(crypto.randomInt(1000, 10000));
    if (!weak.has(pin)) return pin;
  }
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

export async function generateSixDigitCode() {
  let code = '';
  for (let attempt = 0; attempt < 20; attempt++) {
    const candidate = String(crypto.randomInt(100000, 1000000));
    const existing = await db.get('SELECT code, expires_at FROM pairing_codes WHERE code = $1', [candidate]);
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
