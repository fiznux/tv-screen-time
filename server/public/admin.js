import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  onAuthStateChanged,
  signOut
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';

const firebaseConfig = {
  apiKey: "AIzaSyAGkuQkFPy-4ssQ2B4VAMaFcNc_Yr1OhnY",
  authDomain: "auth-tv.playz.id",
  projectId: "tv-easy-control",
  storageBucket: "tv-easy-control.firebasestorage.app",
  messagingSenderId: "586201655808",
  appId: "1:586201655808:web:bef30a4653931ba50186e5",
  measurementId: "G-XQMGRHEMR6"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const provider = new GoogleAuthProvider();
let idToken = null;

const el = (id) => document.getElementById(id);

function esc(s) {
  return String(s || '').replace(/[&<>"']/g, (m) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[m]));
}

function fmtTime(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString();
}

function fmtDuration(sec) {
  const s = Math.max(0, Number(sec || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function setFeedback(id, msg = '', type = 'error') {
  const box = el(id);
  if (!box) return;
  if (!msg) {
    box.textContent = '';
    box.className = 'inline-feedback hidden';
    return;
  }
  box.textContent = msg;
  box.className = `inline-feedback ${type === 'success' ? 'is-success' : 'is-error'}`;
}

async function adminApi(path, opts = {}) {
  const token = await auth.currentUser?.getIdToken();
  const res = await fetch(path, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token || idToken}`,
      ...(opts.headers || {})
    }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function renderOverview(data) {
  const k = data.kpis;
  el('admin-kpis').innerHTML = [
    { label: 'Total Users', val: k.totalUsers, sub: `${k.onlineUsersNow} online now` },
    { label: 'Households', val: k.totalHouseholds, sub: `${k.lifetimeHouseholds} Lifetime` },
    { label: 'Connected Devices', val: `${k.onlineDevicesNow} / ${k.totalDevices}`, sub: `${k.tvCount} TVs • ${k.phoneCount} Phones` },
    { label: 'Support Inbox', val: k.totalContacts, sub: 'Messages received' }
  ].map((c) => `
    <div class="admin-kpi">
      <div class="admin-kpi-label">${esc(c.label)}</div>
      <div class="admin-kpi-val">${esc(c.val)}</div>
      <div class="admin-kpi-sub">${esc(c.sub)}</div>
    </div>
  `).join('');

  el('set-price-idr').value = data.settings.lifetimePriceIdr;
  el('set-price-usd').value = data.settings.lifetimePriceUsd;
  el('set-demo-billing').checked = Boolean(data.settings.enableDemoBilling);
  el('set-maintenance').checked = Boolean(data.settings.maintenanceMode);

  el('admin-users-body').innerHTML = data.users.map((u) => `
    <tr>
      <td><strong>${esc(u.name || '—')}</strong><div class="muted" style="font-size:12px;">${esc(u.email)}</div></td>
      <td>${u.is_disabled ? '<span class="pill locked">Disabled</span>' : u.isOnlineNow ? '<span class="pill online">● Online</span>' : '<span class="pill offline">Offline</span>'}</td>
      <td>${Number(u.login_count || 0)}</td>
      <td>${fmtTime(u.last_login_at || u.created_at)}</td>
      <td>${fmtDuration(u.total_session_seconds)}</td>
      <td>${Number(u.household_count || 0)}</td>
      <td>
        <div class="admin-actions">
          <button type="button" class="btn btn-ghost btn-sm" data-revoke="${esc(u.uid)}">Force Re-Login</button>
          <button type="button" class="btn btn-ghost btn-sm" data-disable="${esc(u.uid)}">${u.is_disabled ? 'Enable' : 'Disable'}</button>
        </div>
      </td>
    </tr>
  `).join('');

  el('admin-devices-body').innerHTML = data.devices.map((d) => `
    <tr>
      <td><strong>${esc(d.name)}</strong></td>
      <td>${esc(d.device_type || 'tv')}</td>
      <td>${esc(d.household_name)} <span class="muted">(${esc(d.household_slug)})</span></td>
      <td>${d.liveWsConnected ? '<span class="pill online">● Live WS</span>' : d.is_online ? '<span class="pill online">Polling</span>' : '<span class="pill offline">Offline</span>'}</td>
      <td>${d.is_locked ? '<span class="pill locked">Locked</span>' : d.is_paused ? '<span class="pill paused">Paused</span>' : '<span class="pill">Active</span>'}</td>
      <td>${fmtTime(d.last_seen_at)}</td>
    </tr>
  `).join('');

  el('admin-households-body').innerHTML = data.households.map((h) => `
    <tr>
      <td><strong>${esc(h.name)}</strong><div class="muted" style="font-size:12px;">/${esc(h.slug)}</div></td>
      <td>${esc(h.owner_email || '—')}</td>
      <td>${Number(h.member_count || 0)}</td>
      <td>${Number(h.tv_count || 0)}</td>
      <td><span class="pill ${h.plan === 'lifetime' ? 'online' : ''}">${esc(h.plan)}</span></td>
      <td>
        <button type="button" class="btn btn-ghost btn-sm" data-toggle-plan="${esc(h.id)}" data-next-plan="${h.plan === 'lifetime' ? 'free' : 'lifetime'}">
          Set ${h.plan === 'lifetime' ? 'Free' : 'Lifetime'}
        </button>
      </td>
    </tr>
  `).join('');

  const combinedLogs = [
    ...data.auditLogs.map((a) => ({
      ts: a.created_at,
      actor: a.admin_email,
      action: a.action,
      details: `${a.target || ''} ${a.details || ''}`.trim()
    })),
    ...data.contacts.map((c) => ({
      ts: c.created_at,
      actor: c.email,
      action: 'contact_message',
      details: c.message
    }))
  ].sort((a, b) => b.ts - a.ts).slice(0, 60);

  el('admin-logs-body').innerHTML = combinedLogs.map((row) => `
    <tr>
      <td>${fmtTime(row.ts)}</td>
      <td>${esc(row.actor)}</td>
      <td><span class="pill">${esc(row.action)}</span></td>
      <td style="max-width:340px; word-break:break-word;">${esc(row.details)}</td>
    </tr>
  `).join('');
}

async function loadOverview() {
  try {
    const data = await adminApi('/api/admin/overview');
    el('admin-gate').classList.add('hidden');
    el('admin-main').classList.remove('hidden');
    el('btn-admin-refresh').classList.remove('hidden');
    el('btn-admin-signout').classList.remove('hidden');
    renderOverview(data);
  } catch (err) {
    el('admin-main').classList.add('hidden');
    el('admin-gate').classList.remove('hidden');
    el('admin-gate-title').textContent = 'Access Restricted';
    el('admin-gate-msg').textContent = err.message || 'Only verified administrator account can view this page.';
    el('btn-admin-signout').classList.remove('hidden');
  }
}

el('btn-admin-signin')?.addEventListener('click', () => signInWithPopup(auth, provider));
el('btn-admin-signout')?.addEventListener('click', async () => {
  await signOut(auth);
  window.location.href = '/';
});
el('btn-admin-refresh')?.addEventListener('click', loadOverview);

el('form-admin-settings')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  setFeedback('admin-settings-feedback', '');
  try {
    await adminApi('/api/admin/settings', {
      method: 'POST',
      body: JSON.stringify({
        lifetimePriceIdr: Number(el('set-price-idr').value),
        lifetimePriceUsd: el('set-price-usd').value.trim(),
        enableDemoBilling: el('set-demo-billing').checked,
        maintenanceMode: el('set-maintenance').checked
      })
    });
    setFeedback('admin-settings-feedback', '✓ Settings saved and applied.', 'success');
    await loadOverview();
  } catch (err) {
    setFeedback('admin-settings-feedback', err.message, 'error');
  }
});

el('admin-users-body')?.addEventListener('click', async (e) => {
  const revokeBtn = e.target.closest('[data-revoke]');
  const disableBtn = e.target.closest('[data-disable]');
  setFeedback('admin-users-feedback', '');
  try {
    if (revokeBtn) {
      await adminApi(`/api/admin/users/${encodeURIComponent(revokeBtn.dataset.revoke)}/revoke-session`, { method: 'POST' });
      setFeedback('admin-users-feedback', '✓ Active session revoked. User must re-authenticate with Google.', 'success');
      await loadOverview();
    } else if (disableBtn) {
      const res = await adminApi(`/api/admin/users/${encodeURIComponent(disableBtn.dataset.disable)}/toggle-disable`, { method: 'POST' });
      setFeedback('admin-users-feedback', res.isDisabled ? '✓ User disabled.' : '✓ User re-enabled.', 'success');
      await loadOverview();
    }
  } catch (err) {
    setFeedback('admin-users-feedback', err.message, 'error');
  }
});

el('admin-households-body')?.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-toggle-plan]');
  if (!btn) return;
  try {
    await adminApi(`/api/admin/households/${encodeURIComponent(btn.dataset.togglePlan)}/plan`, {
      method: 'POST',
      body: JSON.stringify({ plan: btn.dataset.nextPlan })
    });
    await loadOverview();
  } catch (err) {
    alert(err.message);
  }
});

onAuthStateChanged(auth, async (user) => {
  if (!user) {
    idToken = null;
    el('admin-main').classList.add('hidden');
    el('admin-gate').classList.remove('hidden');
    el('admin-gate-title').textContent = 'Admin Sign In';
    el('admin-gate-msg').textContent = 'Sign in with the verified administrator Google account to continue.';
    el('btn-admin-signin').classList.remove('hidden');
    return;
  }
  el('btn-admin-signin').classList.add('hidden');
  idToken = await user.getIdToken();
  await loadOverview();
});
