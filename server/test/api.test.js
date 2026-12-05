import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-st-test-'));
process.env.DATA_DIR = tmpDir;
process.env.ALLOW_DEV_AUTH = 'true';
process.env.NODE_ENV = 'test';
delete process.env.RESEND_KEY;
delete process.env.RESEND_API_KEY;
delete process.env.SMTP_USER;
delete process.env.GMAIL_USER;

const { server, db, closeRedis } = await import('../src/server.js');
const { redis } = await import('../src/redis.js');

let baseUrl = '';

test.before(async () => {
  await db.query('TRUNCATE users, households, household_members, household_invites, tvs, pairing_codes, contact_messages, billing_orders, app_settings, admin_audit_logs, device_logs, device_app_usage RESTART IDENTITY CASCADE');
  await redis.flushdb();
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await Promise.allSettled([db.close(), closeRedis()]);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function api(pathname, { method = 'GET', token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

test('full multi-user household, invite, TV pairing, timer & lock flow', async () => {
  const dadToken = 'dev:uid-dad:dad@example.com:Dad';
  const momToken = 'dev:uid-mom:mom@example.com:Mom';

  // 1. Dad creates household
  const hh = await api('/api/households', {
    method: 'POST',
    token: dadToken,
    body: { name: 'Keluarga Harmoni', slug: 'keluarga-harmoni' }
  });
  assert.equal(hh.status, 201);
  assert.equal(hh.data.slug, 'keluarga-harmoni');

  // 1b. Free plan blocks co-parent invites until upgraded
  const freeInv = await api('/api/households/keluarga-harmoni/invites', {
    method: 'POST',
    token: dadToken,
    body: { email: 'mom@example.com' }
  });
  assert.equal(freeInv.status, 403);
  assert.equal(freeInv.data.code, 'PLAN_UPGRADE_REQUIRED');

  // 1c. Dummy payment gateway checkout is disabled by default unless ENABLE_DEMO_BILLING=true
  const checkoutDisabledRes = await api('/api/billing/checkout', {
    method: 'POST',
    token: dadToken,
    body: {
      householdSlug: 'keluarga-harmoni',
      planKey: 'lifetime',
      paymentMethod: 'qris'
    }
  });
  assert.equal(checkoutDisabledRes.status, 503);

  process.env.ENABLE_DEMO_BILLING = 'true';
  const checkoutRes = await api('/api/billing/checkout', {
    method: 'POST',
    token: dadToken,
    body: {
      householdSlug: 'keluarga-harmoni',
      planKey: 'lifetime',
      paymentMethod: 'qris'
    }
  });
  delete process.env.ENABLE_DEMO_BILLING;
  assert.equal(checkoutRes.status, 201);
  assert.equal(checkoutRes.data.demo, true);
  assert.equal(checkoutRes.data.plan, 'lifetime');

  const hhAfter = await api('/api/households/keluarga-harmoni', { token: dadToken });
  assert.equal(hhAfter.data.household.plan, 'lifetime');

  // 2. Dad creates invite link for Mom (now on Lifetime)
  const inv = await api('/api/households/keluarga-harmoni/invites', {
    method: 'POST',
    token: dadToken,
    body: { email: 'mom@example.com' }
  });
  assert.equal(inv.status, 201);
  assert.ok(inv.data.token);

  // 2b. Public invite preview must NOT leak invited_email; stranger cannot accept email-restricted invite
  const invPreview = await api(`/api/invites/${inv.data.token}`);
  assert.equal(invPreview.status, 200);
  assert.equal(invPreview.data.invited_email, undefined);

  const strangerToken = 'dev:uid-stranger:stranger@example.com:Stranger';
  const strangerAcc = await api(`/api/invites/${inv.data.token}/accept`, {
    method: 'POST',
    token: strangerToken
  });
  assert.equal(strangerAcc.status, 403);

  // 3. Mom accepts invite
  const acc = await api(`/api/invites/${inv.data.token}/accept`, {
    method: 'POST',
    token: momToken
  });
  assert.equal(acc.status, 200);
  assert.equal(acc.data.slug, 'keluarga-harmoni');

  // 4. TV requests 6-digit pairing code
  const pairReq = await api('/api/tv/pair/request', { method: 'POST' });
  assert.equal(pairReq.status, 200);
  assert.equal(pairReq.data.code.length, 6);

  // 5. Dad pairs the TV
  const pairRes = await api('/api/tvs/pair', {
    method: 'POST',
    token: dadToken,
    body: {
      code: pairReq.data.code,
      name: 'Living Room',
      householdSlug: 'keluarga-harmoni'
    }
  });
  assert.equal(pairRes.status, 201);
  const tvId = pairRes.data.tv.id;

  // 6. TV polls pairing status with wrong secret -> 403, with valid pairSecret -> 200 (one-time token)
  const badStatusRes = await api(`/api/tv/pair/status?code=${pairReq.data.code}&secret=wrong`);
  assert.equal(badStatusRes.status, 403);

  const statusRes = await api(`/api/tv/pair/status?code=${pairReq.data.code}&secret=${pairReq.data.pairSecret}`);
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.data.paired, true);
  assert.ok(statusRes.data.deviceToken.startsWith('tv_'));

  // 7. Mom starts a 10 min timer on the shared TV
  const startRes = await api(`/api/tvs/${tvId}/control`, {
    method: 'POST',
    token: momToken,
    body: { action: 'start', minutes: 10 }
  });
  assert.equal(startRes.status, 200);
  assert.equal(startRes.data.tv.isLocked, false);
  assert.ok(startRes.data.tv.remainingSeconds >= 595);

  // 8. TV polls state via deviceToken
  const pollRes = await fetch(`${baseUrl}/api/tv/poll`, {
    headers: { 'x-device-token': statusRes.data.deviceToken }
  });
  assert.equal(pollRes.status, 200);
  const pollData = await pollRes.json();
  assert.equal(pollData.name, 'Living Room');
  assert.equal(pollData.isLocked, false);
  assert.ok(pollData.remainingSeconds >= 595);

  // 9. Dad locks TV immediately
  const lockRes = await api(`/api/tvs/${tvId}/control`, {
    method: 'POST',
    token: dadToken,
    body: { action: 'lock' }
  });
  assert.equal(lockRes.status, 200);
  assert.equal(lockRes.data.tv.isLocked, true);
  assert.equal(lockRes.data.tv.remainingSeconds, 0);

  // 10. Mom unlocks TV
  const unlockRes = await api(`/api/tvs/${tvId}/control`, {
    method: 'POST',
    token: momToken,
    body: { action: 'unlock' }
  });
  assert.equal(unlockRes.status, 200);
  assert.equal(unlockRes.data.tv.isLocked, false);

  // 11. Contact support form
  const contactRes = await api('/api/contact', {
    method: 'POST',
    body: {
      email: 'parent@example.com',
      message: 'Need help pairing our Living Room TV.'
    }
  });
  assert.equal(contactRes.status, 201);
  assert.equal(contactRes.data.ok, true);
  assert.equal(contactRes.data.forwardTo, undefined);

  // 12. Parent requests TV screenshot, TV polls & uploads, parent fetches
  const shotReq = await api(`/api/tvs/${tvId}/screenshot`, {
    method: 'POST',
    token: dadToken
  });
  assert.equal(shotReq.status, 200);
  assert.ok(shotReq.data.requestId.startsWith('shot_'));

  const pollShotRes = await fetch(`${baseUrl}/api/tv/poll`, {
    headers: { 'x-device-token': statusRes.data.deviceToken }
  }).then((r) => r.json());
  assert.equal(pollShotRes.pendingScreenshotRequestId, shotReq.data.requestId);

  const sampleImg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/';
  const uploadShotRes = await fetch(`${baseUrl}/api/tv/screenshot`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-device-token': statusRes.data.deviceToken
    },
    body: JSON.stringify({ requestId: shotReq.data.requestId, imageDataUrl: sampleImg })
  });
  assert.equal(uploadShotRes.status, 200);

  const fetchedShot = await api(`/api/tvs/${tvId}/screenshot`, { token: momToken });
  assert.equal(fetchedShot.status, 200);
  assert.equal(fetchedShot.data.imageDataUrl, sampleImg);

  // Ephemeral relay buffer is cleared once delivered (not persisted on server)
  const fetchedShotAgain = await api(`/api/tvs/${tvId}/screenshot`, { token: momToken });
  assert.equal(fetchedShotAgain.status, 200);
  assert.equal(fetchedShotAgain.data.imageDataUrl, null);

  // 13. Pair an Android Smartphone (deviceType = 'phone')
  const phoneReq = await api('/api/tv/pair/request', {
    method: 'POST',
    body: { deviceType: 'phone' }
  });
  assert.equal(phoneReq.status, 200);
  assert.equal(phoneReq.data.deviceType, 'phone');

  const pairPhoneRes = await api('/api/tvs/pair', {
    method: 'POST',
    token: dadToken,
    body: {
      code: phoneReq.data.code,
      name: "Kid's Android Phone",
      householdSlug: 'keluarga-harmoni'
    }
  });
  assert.equal(pairPhoneRes.status, 201);
  assert.equal(pairPhoneRes.data.tv.deviceType, 'phone');

  // 14. Daily scheduled allowance & auto-reset
  const schedRes = await api(`/api/tvs/${tvId}/control`, {
    method: 'POST',
    token: dadToken,
    body: { action: 'schedule', dailyLimitMinutes: 60, resetHour: 6, tzOffsetMinutes: 420 }
  });
  assert.equal(schedRes.status, 200);
  assert.equal(schedRes.data.tv.dailyLimitMinutes, 60);
  assert.equal(schedRes.data.tv.dailyResetHour, 6);
  assert.equal(schedRes.data.tv.isLocked, false);
  assert.ok(schedRes.data.tv.remainingSeconds >= 3595);

  const schedOffRes = await api(`/api/tvs/${tvId}/control`, {
    method: 'POST',
    token: dadToken,
    body: { action: 'schedule', dailyLimitMinutes: null }
  });
  assert.equal(schedOffRes.status, 200);
  assert.equal(schedOffRes.data.tv.dailyLimitMinutes, null);

  // 16. Verify random default PIN (never 1234), reject weak PINs, and update 4-digit PIN
  assert.match(String(hhAfter.data.household.parent_pin), /^\d{4}$/);
  assert.notEqual(hhAfter.data.household.parent_pin, '1234');

  const weakPinRes = await api('/api/households/keluarga-harmoni/pin', {
    method: 'POST',
    token: dadToken,
    body: { pin: '1234' }
  });
  assert.equal(weakPinRes.status, 400);

  const nonOwnerPinRes = await api('/api/households/keluarga-harmoni/pin', {
    method: 'POST',
    token: momToken,
    body: { pin: '5678' }
  });
  assert.equal(nonOwnerPinRes.status, 403);

  const wsTicketRes = await api('/api/ws-ticket', { method: 'POST', token: dadToken });
  assert.equal(wsTicketRes.status, 200);
  assert.ok(wsTicketRes.data.ticket && wsTicketRes.data.ticket.length >= 32);

  const pinRes = await api('/api/households/keluarga-harmoni/pin', {
    method: 'POST',
    token: dadToken,
    body: { pin: '5678' }
  });
  assert.equal(pinRes.status, 200);
  assert.equal(pinRes.data.parentPin, '5678');

  const pollPinRes = await fetch(`${baseUrl}/api/tv/poll`, {
    headers: { 'x-device-token': statusRes.data.deviceToken }
  }).then((r) => r.json());
  assert.equal(pollPinRes.parentPin, '5678');

  const syncRes = await api('/api/households/keluarga-harmoni/sync', {
    method: 'POST',
    token: dadToken
  });
  assert.equal(syncRes.status, 200);
  assert.equal(syncRes.data.ok, true);
  assert.equal(syncRes.data.totalDevices, 2);

  // 17. Host removes member, and member can re-join & leave household
  const removeMomRes = await api('/api/households/keluarga-harmoni/members/uid-mom', {
    method: 'DELETE',
    token: dadToken
  });
  assert.equal(removeMomRes.status, 200);

  const momMeAfterRemove = await api('/api/me', { token: momToken });
  assert.equal(momMeAfterRemove.data.households.length, 0);

  // Re-invite & Mom leaves on her own
  const inv2 = await api('/api/households/keluarga-harmoni/invites', {
    method: 'POST',
    token: dadToken,
    body: { email: 'mom@example.com' }
  });
  assert.equal(inv2.data.addedImmediately, true);

  const leaveRes = await api('/api/households/keluarga-harmoni/leave', {
    method: 'POST',
    token: momToken
  });
  assert.equal(leaveRes.status, 200);

  const momMeAfterLeave = await api('/api/me', { token: momToken });
  assert.equal(momMeAfterLeave.data.households.length, 0);

  // Join existing household by slug + 4-digit Safety PIN
  const badJoinPinRes = await api('/api/households/keluarga-harmoni/join-by-pin'.replace('/keluarga-harmoni', ''), {
    method: 'POST',
    token: momToken,
    body: { slug: 'keluarga-harmoni', pin: '0000' }
  });
  assert.equal(badJoinPinRes.status, 403);

  const joinPinRes = await api('/api/households/join-by-pin', {
    method: 'POST',
    token: momToken,
    body: { slug: 'keluarga-harmoni', pin: '5678' }
  });
  assert.equal(joinPinRes.status, 200);
  assert.equal(joinPinRes.data.slug, 'keluarga-harmoni');

  // Mom leaves again before Dad deletes his solo household
  await api('/api/households/keluarga-harmoni/leave', { method: 'POST', token: momToken });

  // 17b. Admin Console security & settings (only hafid.setiawan@gmail.com)
  const adminToken = 'dev:uid-admin:hafid.setiawan@gmail.com:Fid Admin';
  const dadMeAdminCheck = await api('/api/me', { token: dadToken });
  assert.equal(dadMeAdminCheck.data.isAdmin, false);

  const nonAdminRes = await api('/api/admin/overview', { token: dadToken });
  assert.equal(nonAdminRes.status, 403);

  const adminMe = await api('/api/me', { token: adminToken });
  assert.equal(adminMe.data.isAdmin, true);

  const adminOverview = await api('/api/admin/overview', { token: adminToken });
  assert.equal(adminOverview.status, 200);
  assert.ok(adminOverview.data.kpis.totalUsers >= 2);

  const updateSetRes = await api('/api/admin/settings', {
    method: 'POST',
    token: adminToken,
    body: { lifetimePriceIdr: 149000, lifetimePriceUsd: '14.99', enableDemoBilling: false, maintenanceMode: false }
  });
  assert.equal(updateSetRes.status, 200);

  const pubCfg = await api('/api/config/public');
  assert.equal(pubCfg.status, 200);
  assert.equal(pubCfg.data.lifetimePriceIdr, 149000);

  // 18. Self-service account & data deletion
  const deleteMeRes = await api('/api/me', {
    method: 'DELETE',
    token: dadToken
  });
  assert.equal(deleteMeRes.status, 200);
  assert.equal(deleteMeRes.data.ok, true);
  assert.equal(deleteMeRes.data.deletedHouseholds, 1);

  const dadAfterDelete = await api('/api/me', { token: dadToken });
  assert.equal(dadAfterDelete.data.households.length, 0);
});
