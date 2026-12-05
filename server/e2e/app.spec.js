import { test, expect } from '@playwright/test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-st-e2e-'));
process.env.DATA_DIR = tmpDir;
process.env.ALLOW_DEV_AUTH = 'true';
process.env.ENABLE_DEMO_BILLING = 'true';
process.env.NODE_ENV = 'test';
delete process.env.RESEND_KEY;
delete process.env.RESEND_API_KEY;
delete process.env.SMTP_USER;
delete process.env.GMAIL_USER;

const { server, db, closeRedis } = await import('../src/server.js');
const { redis } = await import('../src/redis.js');

let baseUrl = '';

test.beforeAll(async () => {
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

test.afterAll(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await Promise.allSettled([db.close(), closeRedis()]);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function mockFirebase(page, devToken = 'dev:uid-e2e:e2e@example.com:E2E Parent') {
  await page.route('https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js', (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      body: 'export function initializeApp(cfg) { return { cfg }; }'
    })
  );
  await page.route('https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js', (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `
        export class GoogleAuthProvider {}
        export function getAuth() { return {}; }
        export function getRedirectResult() { return Promise.resolve(null); }
        export function signInWithPopup() { return Promise.resolve({ user: mockUser }); }
        export function signInWithRedirect() { return Promise.resolve(); }
        export function signOut() { return Promise.resolve(); }
        const mockUser = {
          uid: 'uid-e2e',
          email: 'e2e@example.com',
          displayName: 'E2E Parent',
          photoURL: '',
          getIdToken: async () => ${JSON.stringify(devToken)}
        };
        export function onAuthStateChanged(_auth, cb) {
          setTimeout(() => cb(mockUser), 10);
          return () => {};
        }
      `
    })
  );
  await page.route('https://www.gstatic.com/firebasejs/10.14.1/firebase-analytics.js', (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `
        export function getAnalytics() { return {}; }
        export function isSupported() { return Promise.resolve(false); }
        export function logEvent() {}
        export function setUserId() {}
        export function setUserProperties() {}
      `
    })
  );
}

test('landing page shows Google Play Store as step 01 and submits contact form', async ({ page }) => {
  await page.goto(`${baseUrl}/`);

  const step01 = page.locator('.wa-step-card').first();
  await expect(step01.locator('.step-num')).toHaveText('01');
  await expect(step01).toContainText('Google Play Store');
  await expect(step01).toContainText('Screen Time Control');

  await expect(page.locator('.setup-guide-card').first()).toContainText('Google Play Store');

  const contactForm = page.locator('#form-contact-landing');
  await contactForm.locator('[name="email"]').fill('parent-e2e@example.com');
  await contactForm.locator('[name="message"]').fill('Testing landing contact form.');
  await contactForm.locator('button[type="submit"]').click();
  await expect(contactForm.locator('[data-contact-success]')).toBeVisible();
});

test('dashboard household create, ellipsis rename/leave, and Daily Schedule toggle + wheel picker', async ({ page }) => {
  const devToken = 'dev:uid-e2e:e2e@example.com:E2E Parent';
  await mockFirebase(page, devToken);

  await page.goto(`${baseUrl}/app`);

  // 1. Onboarding: create first household
  await expect(page.locator('#view-create-household')).toBeVisible();
  await page.locator('#input-hh-name').fill('Rendra Home');
  await page.locator('#form-create-household button[type="submit"]').click();

  await expect(page.locator('#view-dashboard')).toBeVisible();
  await expect(page.locator('#dash-hh-name')).toHaveText('Rendra Home');

  // 2. Open Your Households modal -> verify clean row + ellipsis menu rename
  await page.locator('#btn-switch-household').click();
  await expect(page.locator('#modal-households')).toBeVisible();
  await expect(page.locator('#btn-modal-rename-household')).toHaveCount(0);
  await expect(page.locator('#btn-leave-household')).toHaveCount(0);

  await page.locator('.hh-more-btn').first().click();
  await expect(page.locator('.hh-menu-popover').first()).toBeVisible();
  await page.locator('[data-rename-hh]').first().click();

  await expect(page.locator('#form-rename-household')).toBeVisible();
  await page.locator('#input-household-name').fill('Rumah Rendra');
  await page.locator('#form-rename-household button[type="submit"]').click();

  await expect(page.locator('#dash-hh-name')).toHaveText('Rumah Rendra');
  await expect(page.locator('#form-rename-household')).toBeHidden();
  await page.locator('[data-close="modal-households"]').click();

  // Reload and verify renamed household persists (and no stuck loading skeleton)
  await page.reload();
  await expect(page.locator('#view-dashboard')).toBeVisible();
  await expect(page.locator('#dash-hh-name')).toHaveText('Rumah Rendra');

  // 3. Account -> Family & Offline PIN -> Safety & PIN has no misplaced household controls
  await page.locator('#btn-account-menu').click();
  await page.locator('#btn-members').click();
  await page.locator('.setup-tab[data-family-tab="settings"]').click();
  await expect(page.locator('#family-panel-settings #input-parent-pin')).toBeVisible();
  await expect(page.locator('#family-panel-settings #input-household-name')).toHaveCount(0);
  await page.locator('[data-close="modal-family"]').click();

  // 3b. Open Pair a New Device -> Apple-style 6 empty OTP boxes (auto-advance, backspace, paste, incomplete error)
  await page.locator('#btn-empty-add-tv').click();
  await expect(page.locator('#modal-add-tv')).toBeVisible();
  const otpBoxes = page.locator('#pair-otp-group .otp-box');
  await expect(otpBoxes).toHaveCount(6);
  for (let i = 0; i < 6; i++) {
    await expect(otpBoxes.nth(i)).toHaveValue('');
  }
  await otpBoxes.first().click();
  await page.keyboard.type('482915');
  await expect(page.locator('#input-pair-code')).toHaveValue('482-915');
  await page.keyboard.press('Backspace');
  await expect(otpBoxes.nth(5)).toHaveValue('');
  await page.locator('#input-tv-name').fill('Test TV');
  await page.locator('#btn-pair-submit').click();
  await expect(page.locator('#pair-otp-group')).toHaveClass(/is-error/);
  await page.locator('#input-tv-name').fill('');
  await page.locator('[data-close="modal-add-tv"]').click();

  // 4. Pair a device via API and test Daily Schedule toggle + hero allowance + wheel time picker
  const slug = new URL(page.url()).pathname.replace('/', '');
  const pairReq = await page.request.post(`${baseUrl}/api/tv/pair/request`);
  const { code } = await pairReq.json();
  const pairRes = await page.request.post(`${baseUrl}/api/tvs/pair`, {
    headers: { Authorization: `Bearer ${devToken}` },
    data: { code, name: 'Living Room TV', householdSlug: slug }
  });
  expect(pairRes.status()).toBe(201);

  await page.reload();
  await expect(page.locator('.tv-card')).toHaveCount(1);
  await expect(page.locator('.tv-card')).toContainText('Living Room TV');

  // Open TV menu -> Daily Schedule
  await page.locator('.tv-card [data-action="more"]').click();
  await page.locator('#modal-device-actions [data-sheet-action="schedule"]').click();
  await expect(page.locator('#modal-schedule')).toBeVisible();

  // Toggle starts OFF
  await expect(page.locator('#toggle-schedule-enabled')).not.toBeChecked();
  await expect(page.locator('#schedule-toggle-status')).toHaveText('Off · Manual timers only');
  await expect(page.locator('#btn-save-schedule')).toHaveText('Turn Off Daily Schedule');

  // Flip toggle ON
  await page.locator('label[for="toggle-schedule-enabled"]').click();
  await expect(page.locator('#toggle-schedule-enabled')).toBeChecked();
  await expect(page.locator('#schedule-toggle-status')).toHaveText('Active · 60 min/day');
  await expect(page.locator('#btn-save-schedule')).toHaveText('Save Daily Schedule');

  // Test preset chip & -5/+5 stepper
  await page.locator('[data-schedule-preset="30"]').click();
  await expect(page.locator('#input-schedule-minutes')).toHaveValue('30');
  await expect(page.locator('#schedule-toggle-status')).toHaveText('Active · 30 min/day');
  await page.locator('[data-schedule-step="5"]').click();
  await expect(page.locator('#input-schedule-minutes')).toHaveValue('35');

  // Open Apple-style Reset Time wheel, click 07:00 AM, verify auto-collapse
  await page.locator('#btn-schedule-reset-trigger').click();
  await expect(page.locator('#schedule-reset-wheel-wrap')).toBeVisible();
  await page.locator('[data-reset-hour="7"]').click();
  await expect(page.locator('#schedule-reset-pill')).toHaveText('07:00 AM');
  await expect(page.locator('#schedule-reset-wheel-wrap')).toBeHidden();

  // Save Daily Schedule and verify persistence
  await page.locator('#btn-save-schedule').click();
  await expect(page.locator('#modal-schedule')).toBeHidden();

  await page.locator('.tv-card [data-action="more"]').click();
  await page.locator('#modal-device-actions [data-sheet-action="schedule"]').click();
  await expect(page.locator('#toggle-schedule-enabled')).toBeChecked();
  await expect(page.locator('#input-schedule-minutes')).toHaveValue('35');
  await expect(page.locator('#schedule-reset-pill')).toHaveText('07:00 AM');

  // Turn OFF Daily Schedule
  await page.locator('label[for="toggle-schedule-enabled"]').click();
  await expect(page.locator('#btn-save-schedule')).toHaveText('Turn Off Daily Schedule');
  await page.locator('#btn-save-schedule').click();
  await expect(page.locator('#modal-schedule')).toBeHidden();

  // 4b. On Free plan, Activity Log shows lock icon and opens Upgrade modal when clicked
  await page.locator('.tv-card [data-action="more"]').click();
  await expect(page.locator('#modal-device-actions [data-sheet-action="logs"] [data-lifetime-lock]')).toBeVisible();
  await page.locator('#modal-device-actions [data-sheet-action="logs"]').click();
  await expect(page.locator('#modal-checkout')).toBeVisible();
  await expect(page.locator('#checkout-reason-banner')).toContainText('Activity Log');

  // Upgrade to Family Lifetime via checkout modal -> lock icons unlock
  await page.locator('#btn-confirm-checkout').click();
  await expect(page.locator('#checkout-success-box')).toBeVisible();
  await page.locator('[data-close="modal-checkout"]').click();

  // Check daily-grouped 7-day Activity Log (now unlocked)
  await page.locator('.tv-card [data-action="more"]').click();
  await expect(page.locator('#modal-device-actions [data-sheet-action="logs"] [data-lifetime-lock]')).toBeHidden();
  await page.locator('#modal-device-actions [data-sheet-action="logs"]').click();
  await expect(page.locator('#modal-device-logs')).toBeVisible();
  await expect(page.locator('#device-logs-sub')).toHaveText('Daily activity · Last 7 days');
  await expect(page.locator('.device-log-day-header').first()).toHaveText('Today');
  await page.locator('[data-close="modal-device-logs"]').click();

  // 4c. Check App Usage Breakdown modal
  const { tv } = await pairRes.json();
  const statusRes = await page.request.get(`${baseUrl}/api/tv/pair/status?code=${code}`, {
    headers: { 'x-pair-secret': (await pairReq.json()).pairSecret }
  });
  const { deviceToken } = await statusRes.json();
  await page.request.post(`${baseUrl}/api/tv/usage`, {
    headers: { 'x-device-token': deviceToken },
    data: {
      apps: [
        { packageName: 'com.google.android.youtube.tv', appName: 'YouTube', secondsUsed: 2700 },
        { packageName: 'com.netflix.ninja', appName: 'Netflix', secondsUsed: 900 }
      ]
    }
  });
  await expect(page.locator('.tv-card .tv-usage-today')).toHaveText('· Used 1h today');
  await page.locator('.tv-card [data-action="more"]').click();
  await page.locator('#modal-device-actions [data-sheet-action="usage"]').click();
  await expect(page.locator('#modal-device-usage')).toBeVisible();
  await expect(page.locator('.usage-summary-total')).toHaveText('1h 0m');
  await expect(page.locator('.usage-apps-list')).toContainText('YouTube');
  await expect(page.locator('.usage-apps-list')).toContainText('45m');
  await expect(page.locator('.usage-apps-list')).toContainText('Netflix');
  await page.locator('[data-close="modal-device-usage"]').click();

  // 5. Leave Household via ellipsis menu -> warning modal -> Cancel first, then Confirm CTA
  await page.locator('#btn-switch-household').click();
  await page.locator('.hh-more-btn').first().click();
  await page.locator('[data-leave-hh]').first().click();
  await expect(page.locator('#modal-leave-household')).toBeVisible();
  await expect(page.locator('#leave-hh-risk')).toContainText('permanently delete');
  await expect(page.locator('#btn-cancel-leave-hh')).toHaveText('Cancel');
  await page.locator('#btn-cancel-leave-hh').click();
  await expect(page.locator('#modal-leave-household')).toBeHidden();

  await page.locator('.hh-more-btn').first().click();
  await page.locator('[data-leave-hh]').first().click();
  await expect(page.locator('#modal-leave-household')).toBeVisible();
  await page.locator('#btn-confirm-leave-hh').click();
  await expect(page.locator('#view-create-household')).toBeVisible();
});
