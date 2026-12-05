import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import WebSocket from 'ws';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-st-comp-'));
process.env.DATA_DIR = tmpDir;
process.env.ALLOW_DEV_AUTH = 'true';
process.env.NODE_ENV = 'test';
delete process.env.RESEND_KEY;
delete process.env.RESEND_API_KEY;
delete process.env.SMTP_USER;
delete process.env.GMAIL_USER;

const { server, db, closeRedis, applyDailyResets, applyBedtimeChecks } = await import('../src/server.js');
const { initDb } = await import('../src/db.js');
const { redis } = await import('../src/redis.js');

let baseUrl = '';
let wsBaseUrl = '';

test.before(async () => {
  await db.query('TRUNCATE users, households, household_members, household_invites, tvs, pairing_codes, contact_messages, billing_orders, app_settings, admin_audit_logs, device_logs, device_app_usage RESTART IDENTITY CASCADE');
  await redis.flushdb();
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await Promise.allSettled([db.close(), closeRedis()]);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function api(pathname, { method = 'GET', token, deviceToken, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (deviceToken) headers['x-device-token'] = deviceToken;
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data, headers: res.headers };
}

async function pairDevice({ token, householdSlug, name = 'Test TV', deviceType = 'tv' }) {
  const reqRes = await api('/api/tv/pair/request', {
    method: 'POST',
    body: { deviceType }
  });
  assert.equal(reqRes.status, 200);
  const pairRes = await api('/api/tvs/pair', {
    method: 'POST',
    token,
    body: { code: reqRes.data.code, name, householdSlug }
  });
  assert.equal(pairRes.status, 201);
  const statusRes = await api(
    `/api/tv/pair/status?code=${reqRes.data.code}&secret=${reqRes.data.pairSecret}`
  );
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.data.paired, true);
  return {
    tv: pairRes.data.tv,
    deviceToken: statusRes.data.deviceToken,
    code: reqRes.data.code,
    pairSecret: reqRes.data.pairSecret
  };
}

function connectWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { origin: baseUrl });
    const queue = [];
    ws._msgQueue = queue;
    ws.on('message', (raw) => {
      try {
        queue.push(JSON.parse(raw.toString()));
      } catch {}
    });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function nextWsMessage(ws, predicate = () => true, timeoutMs = 4000) {
  if (ws._msgQueue) {
    const idx = ws._msgQueue.findIndex(predicate);
    if (idx >= 0) {
      const [found] = ws._msgQueue.splice(idx, 1);
      return Promise.resolve(found);
    }
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error('Timed out waiting for WS message'));
    }, timeoutMs);

    function onMsg(raw) {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (predicate(msg)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(msg);
      }
    }
    ws.on('message', onMsg);
  });
}

test('health, static pages, and auth guards', async () => {
  const health = await api('/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.ok, true);

  for (const page of [
    '/',
    '/app',
    '/admin',
    '/android-tv-parental-control',
    '/kids-phone-screen-time',
    '/privacy-policy',
    '/terms-of-service'
  ]) {
    const res = await fetch(`${baseUrl}${page}`);
    assert.equal(res.status, 200, `Expected 200 for ${page}`);
    assert.match(res.headers.get('content-type') || '', /text\/html/);
  }

  // Unauthenticated parent endpoints -> 401
  assert.equal((await api('/api/me')).status, 401);
  assert.equal((await api('/api/households', { method: 'POST', body: { name: 'X' } })).status, 401);
  assert.equal((await api('/api/ws-ticket', { method: 'POST' })).status, 401);

  // Unauthenticated device endpoints -> 401
  assert.equal((await api('/api/tv/poll')).status, 401);
  assert.equal((await api('/api/tv/poll', { deviceToken: 'tv_invalid' })).status, 401);
  assert.equal((await api('/api/tv/ack', { method: 'POST', body: {} })).status, 401);
  assert.equal((await api('/api/tv/request-time', { method: 'POST', body: { minutes: 10 } })).status, 401);
});

test('household creation, validation, rename, invite revoke, join-by-pin, and leave', async () => {
  const owner = 'dev:uid-owner1:owner1@example.com:Owner One';
  const partner = 'dev:uid-partner1:partner1@example.com:Partner One';
  const outsider = 'dev:uid-outsider1:outsider1@example.com:Outsider';

  // Empty name falls back to "<Name>'s Home"
  const fallbackHh = await api('/api/households', { method: 'POST', token: owner, body: { name: '   ' } });
  assert.equal(fallbackHh.status, 201);
  assert.equal(fallbackHh.data.name, "Owner One's Home");

  // Create household
  const hh1 = await api('/api/households', {
    method: 'POST',
    token: owner,
    body: { name: 'Rendra Home', slug: 'rendra-home' }
  });
  assert.equal(hh1.status, 201);
  assert.equal(hh1.data.slug, 'rendra-home');

  // Rename: empty -> 400, non-member -> 404, owner -> 200
  assert.equal(
    (await api('/api/households/rendra-home', { method: 'PATCH', token: owner, body: { name: '' } })).status,
    400
  );
  assert.equal(
    (await api('/api/households/rendra-home', { method: 'PATCH', token: outsider, body: { name: 'Hack' } })).status,
    404
  );
  const renamed = await api('/api/households/rendra-home', {
    method: 'PATCH',
    token: owner,
    body: { name: 'Rumah Rendra' }
  });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.data.name, 'Rumah Rendra');

  // Create & revoke invite (requires Lifetime)
  await db.prepare("UPDATE households SET plan = 'lifetime' WHERE slug = 'rendra-home'").run();
  const inv = await api('/api/households/rendra-home/invites', {
    method: 'POST',
    token: owner,
    body: { email: 'someone@example.com' }
  });
  assert.equal(inv.status, 201);
  const rev = await api(`/api/households/rendra-home/invites/${inv.data.token}`, {
    method: 'DELETE',
    token: owner
  });
  assert.equal(rev.status, 200);
  assert.equal((await api(`/api/invites/${inv.data.token}`)).status, 404);

  // PIN validation: weak PINs rejected, valid PIN accepted
  for (const weak of ['0000', '1111', '1234', '4321', '123', 'abcd']) {
    const r = await api('/api/households/rendra-home/pin', {
      method: 'POST',
      token: owner,
      body: { pin: weak }
    });
    assert.equal(r.status, 400, `Weak PIN ${weak} should be rejected`);
  }
  const setPin = await api('/api/households/rendra-home/pin', {
    method: 'POST',
    token: owner,
    body: { pin: '2468' }
  });
  assert.equal(setPin.status, 200);

  // Join by PIN: wrong slug -> 403 (prevents slug enumeration), wrong PIN -> 403, right PIN -> 200
  assert.equal(
    (await api('/api/households/join-by-pin', { method: 'POST', token: partner, body: { slug: 'missing', pin: '2468' } })).status,
    403
  );
  assert.equal(
    (await api('/api/households/join-by-pin', { method: 'POST', token: partner, body: { slug: 'rendra-home', pin: '9999' } })).status,
    403
  );
  const joined = await api('/api/households/join-by-pin', {
    method: 'POST',
    token: partner,
    body: { slug: 'rendra-home', pin: '2468' }
  });
  assert.equal(joined.status, 200);

  // Non-owner partner cannot rename household
  assert.equal(
    (await api('/api/households/rendra-home', { method: 'PATCH', token: partner, body: { name: 'Partner Name' } })).status,
    403
  );

  // Owner leaves shared household -> ownership transfers to partner!
  const ownerLeave = await api('/api/households/rendra-home/leave', {
    method: 'POST',
    token: owner
  });
  assert.equal(ownerLeave.status, 200);

  const partnerDetail = await api('/api/households/rendra-home', { token: partner });
  assert.equal(partnerDetail.status, 200);
  assert.equal(partnerDetail.data.household.role, 'owner');

  // Now partner (as new owner) CAN rename
  const partnerRename = await api('/api/households/rendra-home', {
    method: 'PATCH',
    token: partner,
    body: { name: 'Partner Owned' }
  });
  assert.equal(partnerRename.status, 200);
});

test('device pairing validation, pair-check, duplicate code 409, and unpair', async () => {
  const parent = 'dev:uid-limit:limit@example.com:Limit Parent';
  await api('/api/households', {
    method: 'POST',
    token: parent,
    body: { name: 'Limit Family', slug: 'limit-family' }
  });

  // pair-check invalid code -> 404; invalid length -> 400
  assert.equal((await api('/api/tvs/pair-check?code=000000', { token: parent })).status, 404);
  assert.equal((await api('/api/tvs/pair', { method: 'POST', token: parent, body: { code: '123', householdSlug: 'limit-family' } })).status, 400);

  // Pair 2 devices (TV + phone) on Lifetime
  await db.prepare("UPDATE households SET plan = 'lifetime' WHERE slug = 'limit-family'").run();
  const d1 = await pairDevice({ token: parent, householdSlug: 'limit-family', name: 'TV 1' });
  const d2 = await pairDevice({ token: parent, householdSlug: 'limit-family', name: 'Phone 2', deviceType: 'phone' });
  assert.equal(d2.tv.deviceType, 'phone');

  // Re-using an already-paired code -> 409
  const dupPair = await api('/api/tvs/pair', {
    method: 'POST',
    token: parent,
    body: { code: d1.code, name: 'Dup TV', householdSlug: 'limit-family' }
  });
  assert.equal(dupPair.status, 409);

  // 6th pairing attempt in 60s from same uid triggers 429 rate limit
  const req3 = await api('/api/tv/pair/request', { method: 'POST' });
  const rateLimited = await api(`/api/tvs/pair-check?code=${req3.data.code}`, { token: parent });
  assert.equal(rateLimited.status, 429);

  // Unpair d1 -> d1 token stops working
  const delRes = await api(`/api/tvs/${d1.tv.id}`, { method: 'DELETE', token: parent });
  assert.equal(delRes.status, 200);
  const pollAfterDel = await api('/api/tv/poll', { deviceToken: d1.deviceToken });
  assert.equal(pollAfterDel.status, 401);

  // d2 still works
  assert.equal((await api('/api/tv/poll', { deviceToken: d2.deviceToken })).status, 200);
});

test('timer banking when TV is offline/sleeping & auto-resume on wake via WebSocket', async () => {
  const parent = 'dev:uid-timer:timer@example.com:Timer Parent';
  await api('/api/households', {
    method: 'POST',
    token: parent,
    body: { name: 'Timer Family', slug: 'timer-family' }
  });

  const { tv, deviceToken } = await pairDevice({
    token: parent,
    householdSlug: 'timer-family',
    name: 'Kids TV'
  });

  // 1. TV is OFFLINE: setting daily schedule banks full allowance without starting countdown
  const schedOff = await api(`/api/tvs/${tv.id}/control`, {
    method: 'POST',
    token: parent,
    body: { action: 'schedule', dailyLimitMinutes: 45, resetHour: 6, tzOffsetMinutes: 420 }
  });
  assert.equal(schedOff.status, 200);
  assert.equal(schedOff.data.tv.remainingSeconds, 2700);
  assert.equal(schedOff.data.tv.timerEndsAt, null);

  // 2. TV is OFFLINE: start 10m banks 600s without counting down
  const startOff = await api(`/api/tvs/${tv.id}/control`, {
    method: 'POST',
    token: parent,
    body: { action: 'start', minutes: 10 }
  });
  assert.equal(startOff.status, 200);
  assert.equal(startOff.data.tv.remainingSeconds, 600);
  assert.equal(startOff.data.tv.timerEndsAt, null);

  // 3. TV is OFFLINE: add +5m adds 300s while keeping timer banked
  const addOff = await api(`/api/tvs/${tv.id}/control`, {
    method: 'POST',
    token: parent,
    body: { action: 'add', minutes: 5 }
  });
  assert.equal(addOff.status, 200);
  assert.equal(addOff.data.tv.remainingSeconds, 900);
  assert.equal(addOff.data.tv.timerEndsAt, null);

  // 4. TV connects via WebSocket and sends heartbeat isAwake: false -> stays frozen
  const tvWs = await connectWs(`${wsBaseUrl}/ws/tv?token=${encodeURIComponent(deviceToken)}`);
  try {
    const initialState = await nextWsMessage(tvWs, (m) => m.type === 'state');
    assert.equal(initialState.remainingSeconds, 900);
    assert.equal(initialState.timerEndsAt, null);

    tvWs.send(JSON.stringify({ type: 'heartbeat', isAwake: false, enforcementMode: 'overlay' }));
    await new Promise((r) => setTimeout(r, 80));
    const pollSleeping = await api('/api/tv/poll', { deviceToken });
    assert.equal(pollSleeping.data.isAwake, false);
    assert.equal(pollSleeping.data.timerEndsAt, null);
    assert.equal(pollSleeping.data.remainingSeconds, 900);

    // 5. Kids turn on the TV (heartbeat isAwake: true) -> auto-resumes countdown!
    const wakeStatePromise = nextWsMessage(tvWs, (m) => m.type === 'state' && m.timerEndsAt !== null);
    tvWs.send(JSON.stringify({ type: 'heartbeat', isAwake: true, enforcementMode: 'overlay' }));
    const wakeState = await wakeStatePromise;
    assert.equal(wakeState.isAwake, true);
    assert.ok(wakeState.timerEndsAt > Date.now());
    assert.ok(wakeState.remainingSeconds >= 895 && wakeState.remainingSeconds <= 900);

    // 6. Pause / Resume / Mute / Unmute / Rename / Sleep / Unknown action
    const pauseRes = await api(`/api/tvs/${tv.id}/control`, {
      method: 'POST',
      token: parent,
      body: { action: 'pause' }
    });
    assert.equal(pauseRes.status, 200);
    assert.equal(pauseRes.data.tv.isPaused, true);
    assert.equal(pauseRes.data.tv.timerEndsAt, null);

    const resumeRes = await api(`/api/tvs/${tv.id}/control`, {
      method: 'POST',
      token: parent,
      body: { action: 'resume' }
    });
    assert.equal(resumeRes.status, 200);
    assert.equal(resumeRes.data.tv.isPaused, false);
    assert.ok(resumeRes.data.tv.timerEndsAt > Date.now());

    assert.equal(
      (await api(`/api/tvs/${tv.id}/control`, { method: 'POST', token: parent, body: { action: 'mute' } })).data.tv.isMuted,
      true
    );
    assert.equal(
      (await api(`/api/tvs/${tv.id}/control`, { method: 'POST', token: parent, body: { action: 'unmute' } })).data.tv.isMuted,
      false
    );
    assert.equal(
      (await api(`/api/tvs/${tv.id}/control`, { method: 'POST', token: parent, body: { action: 'rename', name: 'Playroom TV' } })).data.tv.name,
      'Playroom TV'
    );
    assert.equal(
      (await api(`/api/tvs/${tv.id}/control`, { method: 'POST', token: parent, body: { action: 'invalid_action' } })).status,
      400
    );

    // Sleep action sends sleep_tv over WS and locks+mutes
    const sleepMsgPromise = nextWsMessage(tvWs, (m) => m.type === 'sleep_tv');
    const sleepRes = await api(`/api/tvs/${tv.id}/control`, {
      method: 'POST',
      token: parent,
      body: { action: 'sleep' }
    });
    assert.equal(sleepRes.status, 200);
    assert.equal(sleepRes.data.tv.isLocked, true);
    assert.equal(sleepRes.data.tv.isMuted, true);
    await sleepMsgPromise;

    // Activity logs recorded (Lifetime feature)
    await db.prepare("UPDATE households SET plan = 'lifetime' WHERE slug = 'timer-family'").run();
    const logsRes = await api(`/api/tvs/${tv.id}/logs`, { token: parent });
    assert.equal(logsRes.status, 200);
    assert.ok(Array.isArray(logsRes.data.logs));
    assert.ok(logsRes.data.logs.length >= 5);
  } finally {
    tvWs.close();
  }
});

test('time request flow (request -> approve / dismiss) & client WS real-time sync', async () => {
  const parent = 'dev:uid-req:req@example.com:Req Parent';
  await api('/api/households', {
    method: 'POST',
    token: parent,
    body: { name: 'Req Family', slug: 'req-family' }
  });
  const { tv, deviceToken } = await pairDevice({
    token: parent,
    householdSlug: 'req-family',
    name: 'Bedroom TV'
  });

  // Connect parent client WS via ws-ticket
  const ticketRes = await api('/api/ws-ticket', { method: 'POST', token: parent });
  assert.equal(ticketRes.status, 200);
  const clientWs = await connectWs(`${wsBaseUrl}/ws/client?ticket=${encodeURIComponent(ticketRes.data.ticket)}&household=req-family`);
  try {
    // Kids request +15m
    const wsUpdatePromise = nextWsMessage(clientWs, (m) => m.type === 'tv_update' && m.tv?.id === tv.id && m.tv?.pendingTimeRequest);
    const reqTime = await api('/api/tv/request-time', {
      method: 'POST',
      deviceToken,
      body: { minutes: 15 }
    });
    assert.equal(reqTime.status, 200);
    const wsUpdate = await wsUpdatePromise;
    assert.equal(wsUpdate.tv.pendingTimeRequest.requestedMinutes, 15);

    // Parent dismisses
    const dismissRes = await api(`/api/tvs/${tv.id}/control`, {
      method: 'POST',
      token: parent,
      body: { action: 'dismiss_time' }
    });
    assert.equal(dismissRes.status, 200);
    assert.equal(dismissRes.data.tv.pendingTimeRequest, null);

    // Kids request again, parent approves (default +15m = 900s)
    await api('/api/tv/request-time', { method: 'POST', deviceToken, body: { minutes: 20 } });
    const approveRes = await api(`/api/tvs/${tv.id}/control`, {
      method: 'POST',
      token: parent,
      body: { action: 'approve_time' }
    });
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.data.tv.pendingTimeRequest, null);
    assert.equal(approveRes.data.tv.remainingSeconds, 900);
  } finally {
    clientWs.close();
  }
});

test('admin user disable, session revoke, plan override, and contact validation', async () => {
  const admin = 'dev:uid-admin2:hafid.setiawan@gmail.com:Admin';
  const user = 'dev:uid-target:target@example.com:Target User';

  await api('/api/households', {
    method: 'POST',
    token: user,
    body: { name: 'Target Home', slug: 'target-home' }
  });

  // Contact validation
  assert.equal((await api('/api/contact', { method: 'POST', body: { email: '', message: '' } })).status, 400);

  // Admin disables user -> user gets 401 on /api/me
  const disableRes = await api('/api/admin/users/uid-target/toggle-disable', {
    method: 'POST',
    token: admin
  });
  assert.equal(disableRes.status, 200);
  assert.equal(disableRes.data.isDisabled, true);
  assert.equal((await api('/api/me', { token: user })).status, 401);

  // Admin re-enables user -> 200 again
  const enableRes = await api('/api/admin/users/uid-target/toggle-disable', {
    method: 'POST',
    token: admin
  });
  assert.equal(enableRes.status, 200);
  assert.equal(enableRes.data.isDisabled, false);
  assert.equal((await api('/api/me', { token: user })).status, 200);

  // Admin revokes session
  const revokeRes = await api('/api/admin/users/uid-target/revoke-session', {
    method: 'POST',
    token: admin
  });
  assert.equal(revokeRes.status, 200);

  // Admin overrides household plan
  const ov = await api('/api/admin/overview', { token: admin });
  const targetHh = ov.data.households.find((h) => h.slug === 'target-home');
  assert.ok(targetHh);
  const planRes = await api(`/api/admin/households/${targetHh.id}/plan`, {
    method: 'POST',
    token: admin,
    body: { plan: 'lifetime' }
  });
  assert.equal(planRes.status, 200);
  assert.equal(planRes.data.plan, 'lifetime');
});

test('device activity logs keep 7 days of history and prune logs older than 7 days', async () => {
  const parent = 'dev:uid-logs7:logs7@example.com:Logs Parent';
  await api('/api/households', {
    method: 'POST',
    token: parent,
    body: { name: 'Logs Home', slug: 'logs-home' }
  });
  const { tv } = await pairDevice({
    token: parent,
    householdSlug: 'logs-home',
    name: 'Logs TV'
  });

  const now = Date.now();
  const eightDaysAgo = now - 8 * 24 * 60 * 60 * 1000;
  const sixDaysAgo = now - 6 * 24 * 60 * 60 * 1000;

  await db.prepare(`
    INSERT INTO device_logs (tv_id, household_id, actor_name, action, detail, created_at)
    VALUES (?, ?, 'Parent', 'lock', 'old 8d log', ?)
  `).run(tv.id, tv.householdId, eightDaysAgo);

  await db.prepare(`
    INSERT INTO device_logs (tv_id, household_id, actor_name, action, detail, created_at)
    VALUES (?, ?, 'Parent', 'unlock', 'kept 6d log', ?)
  `).run(tv.id, tv.householdId, sixDaysAgo);

  // Free plan blocks 2nd device, logs, and screenshots
  const freeSecondRes = await api('/api/tvs/pair', {
    method: 'POST',
    token: parent,
    body: { code: '999999', name: 'Second TV', householdSlug: 'logs-home' }
  });
  assert.equal(freeSecondRes.status, 403);
  assert.equal(freeSecondRes.data.code, 'PLAN_UPGRADE_REQUIRED');
  const freeLogsRes = await api(`/api/tvs/${tv.id}/logs`, { token: parent });
  assert.equal(freeLogsRes.status, 403);
  assert.equal(freeLogsRes.data.code, 'PLAN_UPGRADE_REQUIRED');
  const freeShotRes = await api(`/api/tvs/${tv.id}/screenshot`, { method: 'POST', token: parent });
  assert.equal(freeShotRes.status, 403);
  assert.equal(freeShotRes.data.code, 'PLAN_UPGRADE_REQUIRED');

  await db.prepare("UPDATE households SET plan = 'lifetime' WHERE slug = 'logs-home'").run();
  const logsRes = await api(`/api/tvs/${tv.id}/logs`, { token: parent });
  assert.equal(logsRes.status, 200);
  const details = logsRes.data.logs.map((l) => l.detail);
  assert.ok(details.includes('kept 6d log'), '6-day-old log should be kept');
  assert.ok(!details.includes('old 8d log'), '8-day-old log should be pruned');

  const remainingOld = await db.prepare('SELECT COUNT(*) AS c FROM device_logs WHERE tv_id = ? AND created_at = ?').get(tv.id, eightDaysAgo);
  assert.equal(remainingOld.c, 0);
});

test('app usage breakdown stores daily usage, keeps 7 days, and prunes older than 7 days', async () => {
  const parent = 'dev:uid-usage:usage@example.com:Usage Parent';
  await api('/api/households', {
    method: 'POST',
    token: parent,
    body: { name: 'Usage Home', slug: 'usage-home' }
  });
  const { tv, deviceToken } = await pairDevice({
    token: parent,
    householdSlug: 'usage-home',
    name: 'Usage TV'
  });

  // Unauthenticated -> 401
  assert.equal((await api('/api/tv/usage', { method: 'POST', body: { apps: [] } })).status, 401);

  const todayDate = new Date(Date.now() + 420 * 60_000).toISOString().slice(0, 10);
  const oldDate = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10);

  // Old 10-day-ago upload gets pruned
  await api('/api/tv/usage', {
    method: 'POST',
    deviceToken,
    body: {
      date: oldDate,
      apps: [{ packageName: 'com.old.app', appName: 'Old App', secondsUsed: 600 }]
    }
  });

  // Today upload
  const upRes = await api('/api/tv/usage', {
    method: 'POST',
    deviceToken,
    body: {
      date: todayDate,
      apps: [
        { packageName: 'com.netflix.ninja', appName: 'Netflix', secondsUsed: 900 },
        { packageName: 'com.google.android.youtube.tv', appName: 'YouTube', secondsUsed: 2700 }
      ]
    }
  });
  assert.equal(upRes.status, 200);
  assert.equal(upRes.data.count, 2);

  // Household state exposes todayUsageSeconds for the device card
  const hhState = await api('/api/households/usage-home', { token: parent });
  assert.equal(hhState.status, 200);
  assert.equal(hhState.data.tvs[0].todayUsageSeconds, 3600);

  // Free plan blocks app usage breakdown, app-rules GET, and app_rules control
  const freeUsageRes = await api(`/api/tvs/${tv.id}/usage`, { token: parent });
  assert.equal(freeUsageRes.status, 403);
  assert.equal(freeUsageRes.data.code, 'PLAN_UPGRADE_REQUIRED');
  const freeRulesRes = await api(`/api/tvs/${tv.id}/app-rules`, { token: parent });
  assert.equal(freeRulesRes.status, 403);
  assert.equal(freeRulesRes.data.code, 'PLAN_UPGRADE_REQUIRED');
  const freeSetRulesRes = await api(`/api/tvs/${tv.id}/control`, {
    method: 'POST',
    token: parent,
    body: { action: 'app_rules', blockedApps: ['com.netflix.ninja'] }
  });
  assert.equal(freeSetRulesRes.status, 403);
  assert.equal(freeSetRulesRes.data.code, 'PLAN_UPGRADE_REQUIRED');

  await db.prepare("UPDATE households SET plan = 'lifetime' WHERE slug = 'usage-home'").run();
  const usageRes = await api(`/api/tvs/${tv.id}/usage`, { token: parent });
  assert.equal(usageRes.status, 200);
  assert.equal(usageRes.data.days.length, 1);
  assert.equal(usageRes.data.days[0].date, todayDate);
  assert.equal(usageRes.data.days[0].totalSeconds, 3600);
  assert.equal(usageRes.data.days[0].apps[0].appName, 'YouTube');
  assert.equal(usageRes.data.days[0].apps[1].appName, 'Netflix');

  // Save per-app blocking, daily cap & Settings Guard on Lifetime (with invalid entries sanitized)
  const saveRulesRes = await api(`/api/tvs/${tv.id}/control`, {
    method: 'POST',
    token: parent,
    body: {
      action: 'app_rules',
      blockedApps: ['com.netflix.ninja', 'com.netflix.ninja', 'invalid package!'],
      appLimits: { 'com.google.android.youtube.tv': 30, 'bad pkg': 10, 'com.zero.app': 0 },
      guardSettingsApps: true
    }
  });
  assert.equal(saveRulesRes.status, 200);
  assert.deepEqual(saveRulesRes.data.tv.blockedApps, ['com.netflix.ninja']);
  assert.deepEqual(saveRulesRes.data.tv.appLimits, { 'com.google.android.youtube.tv': 30 });
  assert.equal(saveRulesRes.data.tv.guardSettingsApps, true);

  const rulesGetRes = await api(`/api/tvs/${tv.id}/app-rules`, { token: parent });
  assert.equal(rulesGetRes.status, 200);
  assert.deepEqual(rulesGetRes.data.blockedApps, ['com.netflix.ninja']);
  assert.equal(rulesGetRes.data.guardSettingsApps, true);
  assert.ok(rulesGetRes.data.knownApps.length >= 2);

  // Non-member cannot access app-rules
  const outsiderRules = await api(`/api/tvs/${tv.id}/app-rules`, { token: 'dev:uid-outsider-rules:out@example.com:Out' });
  assert.equal(outsiderRules.status, 404);
});

test('weekday vs weekend allowance and bedtime quiet hours auto-lock/unlock', async () => {
  const parent = 'dev:uid-bed:bed@example.com:Bed Parent';
  const hhRes = await api('/api/households', {
    method: 'POST',
    token: parent,
    body: { name: 'Bed Home', slug: 'bed-home' }
  });
  const tvId = 'tv_bed_test_1';
  await db.prepare(`
    INSERT INTO tvs (id, household_id, name, device_type, device_token, is_online, is_awake, is_locked, is_paused, remaining_seconds, created_at)
    VALUES (?, ?, 'Bedroom TV', 'tv', 'tok_bed_test_1', 0, 1, 0, 0, 0, ?)
  `).run(tvId, hhRes.data.id, Date.now());
  const tv = { id: tvId };

  // Configure 45m weekday, 90m weekend, reset at 06:00, bedtime 21:00 -> 06:00 (UTC+0 for deterministic test)
  const schedRes = await api(`/api/tvs/${tv.id}/control`, {
    method: 'POST',
    token: parent,
    body: {
      action: 'schedule',
      dailyLimitMinutes: 45,
      weekendLimitMinutes: 90,
      resetHour: 6,
      tzOffsetMinutes: 0,
      bedtimeEnabled: true,
      bedtimeStartHour: 21,
      bedtimeEndHour: 6
    }
  });
  assert.equal(schedRes.status, 200);
  assert.equal(schedRes.data.tv.dailyLimitMinutes, 45);
  assert.equal(schedRes.data.tv.weekendLimitMinutes, 90);
  assert.equal(schedRes.data.tv.bedtimeEnabled, true);
  assert.equal(schedRes.data.tv.bedtimeStartHour, 21);
  assert.equal(schedRes.data.tv.bedtimeEndHour, 6);

  // Force a weekday daytime reset (Friday 2026-12-04 10:00 UTC) -> 45m (2700s)
  await db.prepare('UPDATE tvs SET last_daily_reset_key = NULL, bedtime_active = 0, last_bedtime_key = NULL WHERE id = ?').run(tv.id);
  const fridayDayMs = Date.UTC(2026, 11, 4, 10, 0, 0);
  await applyDailyResets(fridayDayMs);
  let row = await db.prepare('SELECT * FROM tvs WHERE id = ?').get(tv.id);
  assert.equal(row.remaining_seconds, 45 * 60);
  assert.equal(row.is_locked, 0);

  // Enter bedtime (Friday 2026-12-04 22:00 UTC) -> locks & preserves remaining_seconds
  await applyBedtimeChecks(Date.UTC(2026, 11, 4, 22, 0, 0));
  row = await db.prepare('SELECT * FROM tvs WHERE id = ?').get(tv.id);
  assert.equal(row.is_locked, 1);
  assert.equal(row.bedtime_active, 1);
  assert.equal(row.remaining_seconds, 45 * 60);

  // Exit bedtime on Saturday morning (2026-12-05 06:30 UTC) -> unlocks & refills weekend 90m (5400s)
  await applyBedtimeChecks(Date.UTC(2026, 11, 5, 6, 30, 0));
  await applyDailyResets(Date.UTC(2026, 11, 5, 6, 30, 0));
  row = await db.prepare('SELECT * FROM tvs WHERE id = ?').get(tv.id);
  assert.equal(row.bedtime_active, 0);
  assert.equal(row.is_locked, 0);
  assert.equal(row.remaining_seconds, 90 * 60);

  // Manual parent override during bedtime is respected and not re-locked during the same night
  await applyBedtimeChecks(Date.UTC(2026, 11, 5, 22, 0, 0));
  row = await db.prepare('SELECT * FROM tvs WHERE id = ?').get(tv.id);
  assert.equal(row.bedtime_active, 1);
  assert.equal(row.is_locked, 1);

  const overrideRes = await api(`/api/tvs/${tv.id}/control`, {
    method: 'POST',
    token: parent,
    body: { action: 'start', minutes: 15 }
  });
  assert.equal(overrideRes.status, 200);
  assert.equal(overrideRes.data.tv.isLocked, false);
  assert.equal(overrideRes.data.tv.isBedtimeLocked, false);

  // Running bedtime check again during the same night should NOT fight the parent's override
  await applyBedtimeChecks(Date.UTC(2026, 11, 5, 22, 1, 0));
  row = await db.prepare('SELECT * FROM tvs WHERE id = ?').get(tv.id);
  assert.equal(row.is_locked, 0);

  // Bedtime-only mode (no daily limit) with same-day window 13:00 -> 15:00
  const daytimeBedRes = await api(`/api/tvs/${tv.id}/control`, {
    method: 'POST',
    token: parent,
    body: {
      action: 'schedule',
      dailyLimitMinutes: null,
      tzOffsetMinutes: 0,
      bedtimeEnabled: true,
      bedtimeStartHour: 13,
      bedtimeEndHour: 15
    }
  });
  assert.equal(daytimeBedRes.status, 200);
  assert.equal(daytimeBedRes.data.tv.dailyLimitMinutes, null);
  assert.equal(daytimeBedRes.data.tv.bedtimeEnabled, true);

  await db.prepare('UPDATE tvs SET bedtime_active = 0, last_bedtime_key = NULL, is_locked = 0 WHERE id = ?').run(tv.id);
  await applyBedtimeChecks(Date.UTC(2026, 11, 6, 13, 30, 0));
  row = await db.prepare('SELECT * FROM tvs WHERE id = ?').get(tv.id);
  assert.equal(row.is_locked, 1);
  assert.equal(row.bedtime_active, 1);

  await applyBedtimeChecks(Date.UTC(2026, 11, 6, 15, 5, 0));
  row = await db.prepare('SELECT * FROM tvs WHERE id = ?').get(tv.id);
  assert.equal(row.is_locked, 0);
  assert.equal(row.bedtime_active, 0);
});

test('initDb auto-migrates legacy screentime.db SQLite data into PostgreSQL once', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-st-mig-'));
  const prevDataDir = process.env.DATA_DIR;
  try {
    const sqlite = new DatabaseSync(path.join(migDir, 'screentime.db'));
    sqlite.exec(`
      CREATE TABLE users (uid TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE households (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, owner_uid TEXT NOT NULL, plan TEXT NOT NULL DEFAULT 'free', parent_pin TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE household_members (household_id TEXT NOT NULL, uid TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', joined_at INTEGER NOT NULL, PRIMARY KEY (household_id, uid));
      CREATE TABLE tvs (id TEXT PRIMARY KEY, household_id TEXT NOT NULL, name TEXT NOT NULL, device_token TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
    `);
    const now = Date.now();
    sqlite.prepare("INSERT INTO users (uid, email, name, created_at) VALUES ('u_mig', 'mig@example.com', 'Migrated User', ?)").run(now);
    sqlite.prepare("INSERT INTO households (id, slug, name, owner_uid, plan, parent_pin, created_at) VALUES ('hh_mig', 'mig-home', 'Migrated Home', 'u_mig', 'lifetime', '5678', ?)").run(now);
    sqlite.prepare("INSERT INTO household_members (household_id, uid, email, role, joined_at) VALUES ('hh_mig', 'u_mig', 'mig@example.com', 'owner', ?)").run(now);
    sqlite.prepare("INSERT INTO tvs (id, household_id, name, device_token, created_at) VALUES ('tv_mig', 'hh_mig', 'Migrated TV', 'tok_mig_1', ?)").run(now);
    sqlite.close();

    // Clear Postgres so migration runs as on first boot
    await db.query('TRUNCATE users, households, household_members, household_invites, tvs, pairing_codes, contact_messages, billing_orders, app_settings, admin_audit_logs, device_logs, device_app_usage RESTART IDENTITY CASCADE');
    process.env.DATA_DIR = migDir;
    await initDb();

    const userRow = await db.get('SELECT * FROM users WHERE uid = $1', ['u_mig']);
    const hhRow = await db.get('SELECT * FROM households WHERE id = $1', ['hh_mig']);
    const tvRow = await db.get('SELECT * FROM tvs WHERE id = $1', ['tv_mig']);
    const flag = await db.get("SELECT value FROM app_settings WHERE key = 'sqlite_migrated'");
    assert.equal(userRow?.email, 'mig@example.com');
    assert.equal(hhRow?.plan, 'lifetime');
    assert.equal(tvRow?.name, 'Migrated TV');
    assert.equal(flag?.value, '1');
  } finally {
    process.env.DATA_DIR = prevDataDir;
    fs.rmSync(migDir, { recursive: true, force: true });
  }
});
