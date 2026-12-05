import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  onAuthStateChanged,
  signOut
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';

import {
  getAnalytics,
  isSupported as isAnalyticsSupported,
  logEvent,
  setUserId,
  setUserProperties
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-analytics.js';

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

let analyticsInstance = null;
const analyticsReady = isAnalyticsSupported()
  .then((ok) => {
    if (ok) analyticsInstance = getAnalytics(app);
  })
  .catch(() => {});

function trackEvent(name, params = {}) {
  try {
    if (analyticsInstance) {
      logEvent(analyticsInstance, name, params);
    } else {
      analyticsReady.then(() => {
        if (analyticsInstance) logEvent(analyticsInstance, name, params);
      }).catch(() => {});
    }
  } catch {}
}

function trackScreen(viewId) {
  const screenName = String(viewId || '').replace(/^view-/, '');
  trackEvent('screen_view', {
    firebase_screen: screenName,
    firebase_screen_class: 'WebApp'
  });
}

function setAnalyticsUser(user, household = null) {
  try {
    if (!analyticsInstance) return;
    setUserId(analyticsInstance, user?.uid || null);
    const props = {};
    if (household?.plan) props.household_plan = household.plan;
    if (household?.role) props.household_role = household.role;
    if (Object.keys(props).length > 0) {
      setUserProperties(analyticsInstance, props);
    }
  } catch {}
}

let currentUser = null;
let idToken = null;
let households = [];
let activeHousehold = null;
let tvs = [];
let ws = null;
let customTimerTvId = null;
let activeScreenshotTvId = null;

const el = (id) => document.getElementById(id);

function showView(viewId) {
  ['view-loading', 'view-signin', 'view-create-household', 'view-dashboard'].forEach((id) => {
    el(id)?.classList.toggle('hidden', id !== viewId);
  });
  document.body.classList.remove('is-landing');
  if (viewId !== 'view-loading') trackScreen(viewId);
}

function toast(msg, ms = 2600) {
  const t = el('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add('hidden'), ms);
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

function formatDuration(secs) {
  const s = Math.max(0, Math.floor(secs));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(rem)}` : `${pad(m)}:${pad(rem)}`;
}

function parseRoute() {
  const path = window.location.pathname.replace(/^\/+|\/+$/g, '');
  const params = new URLSearchParams(window.location.search);
  const pairParam = params.get('pair');
  const pairType = params.get('type');
  if (path.startsWith('invite/')) {
    return { inviteToken: path.slice('invite/'.length), slug: null, pairCode: pairParam, pairType };
  }
  return { inviteToken: null, slug: path || null, pairCode: pairParam, pairType };
}

async function api(pathname, options = {}) {
  if (!idToken && currentUser) {
    idToken = await currentUser.getIdToken();
  }
  const makeHeaders = (tok) => {
    const h = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    if (tok) h.Authorization = `Bearer ${tok}`;
    return h;
  };

  let res = await fetch(pathname, { ...options, headers: makeHeaders(idToken) });
  if (res.status === 401 && currentUser) {
    idToken = await currentUser.getIdToken(true);
    res = await fetch(pathname, { ...options, headers: makeHeaders(idToken) });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

async function handleInviteIfPresent() {
  const { inviteToken } = parseRoute();
  if (!inviteToken) return null;

  if (!currentUser) {
    try {
      const info = await fetch(`/api/invites/${encodeURIComponent(inviteToken)}`).then((r) => r.json());
      if (info?.household_name) {
        el('invite-preview-text').textContent = `You've been invited to join "${info.household_name}"`;
        el('invite-preview-banner').classList.remove('hidden');
      }
    } catch {}
    return null;
  }

  try {
    const res = await api(`/api/invites/${encodeURIComponent(inviteToken)}/accept`, { method: 'POST' });
    toast(`Joined ${res.name}!`);
    window.history.replaceState({}, '', `/${res.slug}`);
    return res.slug;
  } catch (err) {
    toast(err.message);
    return null;
  }
}

function savePendingPairFromRoute() {
  const { pairCode, pairType } = parseRoute();
  if (pairCode) {
    try {
      sessionStorage.setItem('tv_pending_pair_code', pairCode);
      if (pairType) sessionStorage.setItem('tv_pending_pair_type', pairType);
      else sessionStorage.removeItem('tv_pending_pair_type');
    } catch {}
  }
}

function setAddDeviceModalMode(mode, formattedCode = '', deviceType = 'tv') {
  resetPairFeedback();
  const isQr = mode === 'qr';
  const isPhone = deviceType === 'phone';
  el('pair-manual-section')?.classList.toggle('hidden', isQr);
  el('btn-add-modal-guide')?.classList.toggle('hidden', isQr);
  el('modal-add-tv-title')?.classList.toggle('hidden', isQr);
  el('pair-qr-hero')?.classList.toggle('hidden', !isQr);

  if (isQr) {
    const iconEl = el('pair-qr-icon');
    if (iconEl) {
      iconEl.innerHTML = isPhone
        ? '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="2" width="12" height="20" rx="2"/><path d="M12 18h.01"/></svg>'
        : '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="14" rx="2"/><path d="M8 21h8"/><path d="M12 18v3"/></svg>';
    }
    const qrTitle = el('pair-qr-title');
    if (qrTitle) qrTitle.textContent = isPhone ? 'Pair This Phone' : 'Pair This TV';
    const pill = el('pair-qr-code-pill');
    if (pill) pill.textContent = formattedCode ? `Code ${formattedCode}` : '';
  }

  const label = el('label-tv-name');
  if (label) label.textContent = isQr ? (isPhone ? 'Name this phone' : 'Name this TV') : 'Device Name';

  const submitBtn = el('btn-pair-submit');
  if (submitBtn) submitBtn.textContent = isQr ? (isPhone ? 'Pair Phone' : 'Pair TV') : 'Pair Device';

  if (isQr) {
    const nameInput = el('input-tv-name');
    if (nameInput && !nameInput.value.trim()) {
      nameInput.value = isPhone ? "Kid's Phone" : 'Living Room TV';
    }
  }
}

async function openPendingPairModalIfPresent() {
  const route = parseRoute();
  let pairCode = route.pairCode;
  let pairType = route.pairType;
  if (!pairCode) {
    try {
      pairCode = sessionStorage.getItem('tv_pending_pair_code');
      pairType = sessionStorage.getItem('tv_pending_pair_type');
    } catch {}
  }
  if (!pairCode) return;
  try {
    sessionStorage.removeItem('tv_pending_pair_code');
    sessionStorage.removeItem('tv_pending_pair_type');
  } catch {}
  const digits = String(pairCode).replace(/\D/g, '').slice(0, 6);
  if (digits.length !== 6) return;
  try {
    const check = await api(`/api/tvs/pair-check?code=${encodeURIComponent(digits)}`);
    const resolvedType = check?.deviceType === 'phone' || check?.deviceType === 'tv'
      ? check.deviceType
      : (pairType === 'phone' ? 'phone' : 'tv');
    const formatted = formatPairCode(digits);
    setPairCodeValue(formatted);
    setSelectedDeviceType(resolvedType);
    setAddDeviceModalMode('qr', formatted, resolvedType);
    el('modal-add-tv').classList.remove('hidden');
  } catch (err) {
    toast(err?.message || 'This QR code has expired. Refresh the code on your TV and scan again.');
  }
}

async function loadBootstrap() {
  savePendingPairFromRoute();
  const joinedSlug = await handleInviteIfPresent();
  const me = await api('/api/me');
  households = me.households || [];

  updateProfileUI(me.user, null);
  el('user-area').classList.remove('hidden');
  el('btn-admin-console')?.classList.toggle('hidden', !me.isAdmin);

  if (households.length === 0) {
    el('btn-members')?.classList.add('hidden');
    el('btn-upgrade-plan')?.classList.add('hidden');
    if (el('create-hh-signed-in')) {
      el('create-hh-signed-in').textContent = `Signed in as ${me.user?.email || currentUser?.email || ''}`;
    }
    showView('view-create-household');
    return;
  }

  el('btn-members')?.classList.remove('hidden');
  el('btn-upgrade-plan')?.classList.remove('hidden');

  const { slug } = parseRoute();
  const preferredSlug = joinedSlug || slug;
  const target = households.find((h) => h.slug === preferredSlug) || households[0];
  await openHousehold(target.slug);

  openPendingPairModalIfPresent();
}

function updateProfileUI(user, role) {
  const name = user?.name || currentUser?.displayName || (user?.email || currentUser?.email || 'Parent').split('@')[0];
  const email = user?.email || currentUser?.email || '';
  const pic = user?.picture || currentUser?.photoURL || '';

  if (el('profile-name')) el('profile-name').textContent = name;
  if (el('profile-email')) el('profile-email').textContent = email;
  if (el('profile-short-name')) el('profile-short-name').textContent = String(name || 'Account').split(' ')[0];

  const roleEl = el('profile-role');
  if (roleEl) {
    roleEl.textContent = role || '';
    roleEl.classList.toggle('hidden', !role);
  }

  const pairs = [
    [el('profile-avatar'), el('profile-avatar-fallback')],
    [el('account-modal-avatar'), el('account-modal-avatar-fallback')]
  ];
  for (const [img, fallback] of pairs) {
    if (pic && img) {
      img.src = pic;
      img.classList.remove('hidden');
      fallback?.classList.add('hidden');
    } else {
      img?.classList.add('hidden');
      if (fallback) {
        fallback.textContent = String(name || 'P').trim().charAt(0).toUpperCase();
        fallback.classList.remove('hidden');
      }
    }
  }
}

function closeHouseholdMenus() {
  document.querySelectorAll('.hh-menu-popover').forEach((m) => m.classList.add('hidden'));
  document.querySelectorAll('.hh-more-btn').forEach((b) => b.setAttribute('aria-expanded', 'false'));
}

function renderHouseholdsModal(activeSlug) {
  const list = el('households-list');
  if (!list) return;
  list.innerHTML = households.map((h) => {
    const isActive = h.slug === activeSlug;
    return `
      <div class="hh-option-row ${isActive ? 'is-active' : ''}">
        <button type="button" class="hh-option-main" data-switch-slug="${escapeHtml(h.slug)}">
          <span class="hh-radio-dot" aria-hidden="true">${isActive ? svgIcon('check', 13) : ''}</span>
          <div style="min-width:0;">
            <div class="hh-option-title">${escapeHtml(h.name)}</div>
            <div class="hh-option-sub">tv.playz.id/${escapeHtml(h.slug)} · ${escapeHtml(h.role || 'member')}</div>
          </div>
        </button>
        <button type="button" class="hh-more-btn" data-hh-menu-toggle="${escapeHtml(h.slug)}" aria-haspopup="true" aria-expanded="false" aria-label="Options for ${escapeHtml(h.name)}">
          ${svgIcon('dots', 18)}
        </button>
        <div class="hh-menu-popover hidden" data-hh-menu="${escapeHtml(h.slug)}" role="menu">
          ${h.role === 'owner'
            ? `<button type="button" class="hh-menu-item" data-rename-hh="${escapeHtml(h.slug)}" data-hh-name="${escapeHtml(h.name)}" role="menuitem">${svgIcon('pencil', 15)}<span>Rename</span></button>`
            : ''}
          <button type="button" class="hh-menu-item hh-menu-item-danger" data-leave-hh="${escapeHtml(h.slug)}" data-hh-name="${escapeHtml(h.name)}" role="menuitem">${svgIcon('logout', 15)}<span>Leave Household</span></button>
        </div>
      </div>
    `;
  }).join('');
}

async function openHousehold(slug) {
  const data = await api(`/api/households/${encodeURIComponent(slug)}`);
  activeHousehold = data.household;
  tvs = data.tvs || [];
  updateProfileUI(null, activeHousehold.role);

  if (window.location.pathname !== `/${slug}`) {
    window.history.replaceState({}, '', `/${slug}`);
  }

  renderHouseholdsModal(slug);

  el('dash-hh-name').textContent = activeHousehold.name;
  el('topbar-subtitle').textContent = `tv.playz.id/${activeHousehold.slug}`;
  if (el('input-household-name')) {
    el('input-household-name').value = activeHousehold.name || '';
  }
  if (el('input-parent-pin')) {
    el('input-parent-pin').value = activeHousehold.parent_pin || '';
  }
  updatePlanBadge(activeHousehold.plan);
  setAnalyticsUser(currentUser, activeHousehold);
  trackEvent('household_opened', {
    plan: activeHousehold.plan || 'free',
    role: activeHousehold.role || 'member',
    device_count: tvs.length
  });
  renderTvs();
  renderMembers(data.members || [], data.invites || []);
  showView('view-dashboard');
  connectHouseholdWs(activeHousehold.slug);
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (m) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[m]));
}

function formatLastSeen(ts) {
  if (!ts) return 'Never seen';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function getLiveRemaining(tv) {
  if (tv.isLocked) return 0;
  if (!tv.isPaused && tv.timerEndsAt) {
    return Math.max(0, Math.ceil((tv.timerEndsAt - Date.now()) / 1000));
  }
  return tv.remainingSeconds || 0;
}

function svgIcon(name, size = 16) {
  const paths = {
    tv: '<rect x="2" y="4" width="20" height="13" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/>',
    phone: '<rect x="6" y="2" width="12" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/>',
    dots: '<circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none"/>',
    pause: '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
    play: '<polygon points="6 3 20 12 6 21 6 3"/>',
    lock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    unlock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/>',
    pencil: '<path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
    logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
    check: '<polyline points="20 6 9 17 4 12"/>'
  };
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${paths[name] || ''}</svg>`;
}

let swRegistration = null;
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').then((reg) => {
    swRegistration = reg;
  }).catch(() => {});
}

function notifyTimeRequest(tv) {
  if (!tv?.pendingTimeRequest || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  const title = tv.name || 'Screen Time Control';
  const body = `Asking for ${Number(tv.pendingTimeRequest.requestedMinutes || 15)} more minutes`;
  const opts = {
    body,
    icon: '/icon.svg?v=20261203w',
    tag: `time-req-${tv.id}`,
    data: { url: window.location.pathname }
  };
  if (swRegistration?.showNotification) {
    swRegistration.showNotification(title, opts).catch(() => {});
  } else {
    try { new Notification(title, opts); } catch {}
  }
}

function maybeRequestNotificationsOnce() {
  if (typeof Notification === 'undefined' || Notification.permission !== 'default') return;
  try {
    if (localStorage.getItem('tv_notif_prompted') === '1') return;
    localStorage.setItem('tv_notif_prompted', '1');
  } catch {}
  Notification.requestPermission().catch(() => {});
}

let latestMembersCount = 1;

function updatePartnerShareVisibility() {
  const card = el('partner-share-card');
  if (!card) return;
  let dismissed = false;
  try { dismissed = localStorage.getItem('tv_partner_share_dismissed') === '1'; } catch {}
  const show = tvs.length > 0 && latestMembersCount <= 1 && !dismissed;
  card.classList.toggle('hidden', !show);
}

function formatUsageSummary(seconds) {
  const s = Math.max(0, Math.round(Number(seconds || 0)));
  if (s < 60) return '<1m';
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  if (h > 0 && m > 0) return `${h}h ${m}m`;
  if (h > 0) return `${h}h`;
  return `${m}m`;
}

function renderTvs() {
  const grid = el('tv-grid');
  const empty = el('tv-empty');
  const emptyHelp = el('tv-empty-help');
  const actions = el('dash-actions');

  if (tvs.length === 0) {
    el('dash-hh-meta').textContent = 'No devices yet';
    actions?.classList.add('hidden');
    grid.innerHTML = '';
    empty.classList.remove('hidden');
    emptyHelp?.classList.remove('hidden');
    updatePartnerShareVisibility();
    updatePlanFeatureLocks();
    return;
  }

  el('dash-hh-meta').textContent = `${tvs.length} device${tvs.length === 1 ? '' : 's'}`;
  actions?.classList.remove('hidden');
  empty.classList.add('hidden');
  emptyHelp?.classList.add('hidden');
  updatePartnerShareVisibility();
  updatePlanFeatureLocks();
  grid.innerHTML = tvs.map((tv) => {
    const isPhone = tv.deviceType === 'phone';
    const rem = getLiveRemaining(tv);
    const statusLabel = tv.isLocked
      ? (tv.isBedtimeLocked ? '🌙 Bedtime' : 'Locked')
      : tv.isPaused
        ? 'Paused'
        : rem > 0
          ? formatDuration(rem)
          : 'Unlocked';

    return `
      <article class="tv-card ${tv.isLocked ? 'is-locked' : ''}" data-tv-id="${tv.id}">
        <div class="tv-card-top">
          <div class="tv-card-identity">
            <div class="tv-device-badge ${tv.isLocked ? 'is-locked' : tv.isOnline ? 'is-online' : ''}" aria-hidden="true">
              ${svgIcon(isPhone ? 'phone' : 'tv', 20)}
            </div>
            <div style="min-width:0;">
              <h3 class="tv-name"><span>${escapeHtml(tv.name)}</span></h3>
              <div class="tv-meta-line">
                <span class="tv-status-dot ${tv.isOnline ? 'online' : ''}"></span>
                <span>${tv.isOnline ? 'Online' : formatLastSeen(tv.lastSeenAt)}</span>
                ${tv.isMuted ? '<span>· Muted</span>' : ''}
                ${tv.dailyLimitMinutes ? `<span>· ${tv.dailyLimitMinutes}m/day</span>` : ''}
                ${Number(tv.todayUsageSeconds || 0) > 0 ? `<span class="tv-usage-today">· Used ${formatUsageSummary(tv.todayUsageSeconds)} today</span>` : ''}
              </div>
            </div>
          </div>
          <button class="btn-icon-more" data-action="more" data-tv="${tv.id}" aria-label="More device options" title="More options">
            ${svgIcon('dots', 18)}
          </button>
        </div>

        <div class="tv-timer-box ${tv.isLocked ? 'is-locked-well' : rem > 0 ? 'is-timer-well' : 'is-unlocked-well'}">
          <div class="tv-countdown ${tv.isLocked ? 'is-locked-text' : (!tv.isPaused && rem > 0 && rem <= 120) ? 'is-urgent' : ''}" data-countdown="${tv.id}">
            ${tv.isLocked ? `${svgIcon('lock', 18)}<span>Locked</span>` : statusLabel}
          </div>
        </div>

        ${tv.pendingTimeRequest ? `
          <div class="time-request-bar">
            <span>Asking for +${Number(tv.pendingTimeRequest.requestedMinutes || 15)}m</span>
            <div class="time-request-actions">
              <button class="btn btn-primary btn-sm" data-action="approve-time" data-tv="${tv.id}">Allow</button>
              <button class="btn btn-ghost btn-sm" data-action="dismiss-time" data-tv="${tv.id}">✕</button>
            </div>
          </div>
        ` : ''}

        <div class="tv-controls-primary">
          <button class="btn btn-primary btn-sm" data-action="start-10" data-tv="${tv.id}">+10m</button>
          ${!tv.isLocked && (rem > 0 || tv.isPaused) ? `
            <button class="btn btn-ghost btn-sm" data-action="${tv.isPaused ? 'resume' : 'pause'}" data-tv="${tv.id}">
              ${svgIcon(tv.isPaused ? 'play' : 'pause', 14)}<span>${tv.isPaused ? 'Resume' : 'Pause'}</span>
            </button>
          ` : ''}
          ${tv.isLocked
            ? `<button class="btn btn-success btn-sm" data-action="unlock" data-tv="${tv.id}">${svgIcon('unlock', 14)}<span>Unlock</span></button>`
            : `<button class="btn btn-danger btn-sm" data-action="lock" data-tv="${tv.id}">${svgIcon('lock', 14)}<span>Lock</span></button>`}
        </div>
      </article>
    `;
  }).join('');
  el('btn-modal-rename-household')?.classList.toggle('hidden', activeHousehold?.role !== 'owner');
}

function renderMembers(members, invites = []) {
  latestMembersCount = members.length;
  updatePartnerShareVisibility();
  const memberEmails = new Set(members.map((m) => String(m.email || '').toLowerCase()));
  const memberHtml = members.map((m) => `
    <div class="member-row">
      <div>
        <strong>${escapeHtml(m.name || m.email)}</strong>
        <div class="muted" style="font-size:12px">${escapeHtml(m.email)}</div>
      </div>
      <div style="display:flex; align-items:center; gap:6px;">
        <span class="pill">${escapeHtml(m.role)}</span>
        ${activeHousehold?.role === 'owner' && m.uid !== currentUser?.uid
          ? `<button type="button" class="btn btn-ghost btn-sm" data-remove-member="${escapeHtml(m.uid)}" data-member-name="${escapeHtml(m.name || m.email)}" title="Remove member" style="min-height:28px; padding:2px 8px;">✕</button>`
          : ''}
      </div>
    </div>
  `).join('');

  const pendingHtml = invites
    .filter((inv) => inv.invited_email && !memberEmails.has(String(inv.invited_email).toLowerCase()))
    .map((inv) => `
      <div class="member-row">
        <div>
          <strong>${escapeHtml(inv.invited_email)}</strong>
          <div class="muted" style="font-size:12px">Waiting to sign in at tv.playz.id</div>
        </div>
        <div style="display:flex; align-items:center; gap:6px;">
          <span class="pill paused">Pending</span>
          ${activeHousehold?.role === 'owner'
            ? `<button type="button" class="btn btn-ghost btn-sm" data-revoke-invite="${escapeHtml(inv.token)}" style="min-height:28px; padding:2px 8px;">✕</button>`
            : ''}
        </div>
      </div>
    `).join('');

  el('family-members-list').innerHTML = memberHtml + pendingHtml;
}

async function connectHouseholdWs(slug) {
  if (ws) {
    ws.close();
    ws = null;
  }
  if (!currentUser) return;
  idToken = await currentUser.getIdToken();
  const { ticket } = await api('/api/ws-ticket', { method: 'POST' });
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${window.location.host}/ws/client?ticket=${encodeURIComponent(ticket)}&household=${encodeURIComponent(slug)}`);

  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'tv_list') {
        tvs = msg.tvs || [];
        renderTvs();
      } else if (msg.type === 'tv_update' && msg.tv) {
        const prev = tvs.find((t) => t.id === msg.tv.id);
        const isNewReq = msg.tv.pendingTimeRequest &&
          prev?.pendingTimeRequest?.requestedAt !== msg.tv.pendingTimeRequest.requestedAt;
        const idx = tvs.findIndex((t) => t.id === msg.tv.id);
        if (idx >= 0) tvs[idx] = msg.tv;
        else tvs.push(msg.tv);
        renderTvs();
        if (isNewReq) notifyTimeRequest(msg.tv);
      } else if (msg.type === 'tv_screenshot' && msg.tvId) {
        if (msg.imageDataUrl) {
          cacheScreenshot(msg.tvId, msg.imageDataUrl, msg.capturedAt);
        }
        if (activeScreenshotTvId === msg.tvId) {
          if (msg.error) {
            el('screenshot-status-text').textContent = msg.error;
            toast(msg.error);
          } else if (msg.imageDataUrl) {
            showScreenshotImage(msg.imageDataUrl, msg.capturedAt, msg.tvId);
            trackEvent('screenshot_received', { source: 'ws' });
          }
        }
      }
    } catch {}
  };

  ws.onclose = () => {
    setTimeout(() => {
      if (activeHousehold?.slug === slug && currentUser) {
        connectHouseholdWs(slug);
      }
    }, 3000);
  };
}

// Smooth 1s local countdown tick
setInterval(() => {
  for (const tv of tvs) {
    const node = document.querySelector(`[data-countdown="${tv.id}"]`);
    if (!node) continue;
    const rem = getLiveRemaining(tv);
    if (tv.isLocked) {
      if (!node.querySelector('svg')) {
        node.innerHTML = `${svgIcon('lock', 18)}<span>Locked</span>`;
      }
    } else {
      node.textContent = tv.isPaused ? 'Paused' : rem > 0 ? formatDuration(rem) : 'Unlocked';
    }
    node.classList.toggle('is-locked-text', Boolean(tv.isLocked));
    node.classList.toggle('is-urgent', !tv.isLocked && !tv.isPaused && rem > 0 && rem <= 120);
  }
}, 1000);

// ── Event Handlers ──
async function signInWithGoogle(source = 'button') {
  trackEvent('sign_in_click', { method: 'google', source });
  try {
    const cred = await signInWithPopup(auth, provider);
    if (cred?.user) {
      currentUser = cred.user;
      idToken = await cred.user.getIdToken(true);
      trackEvent('login', { method: 'google', flow: 'popup' });
      await loadBootstrap();
    }
  } catch (err) {
    if (err?.code === 'auth/popup-blocked' || err?.code === 'auth/operation-not-supported-in-this-environment') {
      trackEvent('sign_in_redirect_fallback', { code: err.code });
      await signInWithRedirect(auth, provider);
    } else {
      trackEvent('sign_in_error', { code: err?.code || 'unknown' });
      toast(err.message || 'Sign-in failed');
    }
  }
}

document.querySelectorAll('[data-google-signin]').forEach((btn, idx) => {
  btn.addEventListener('click', () => signInWithGoogle(btn.closest('nav') ? 'navbar' : `cta_${idx}`));
});

el('btn-account-menu')?.addEventListener('click', () => {
  trackEvent('account_menu_opened');
  el('modal-account').classList.remove('hidden');
});
el('btn-signout').addEventListener('click', async () => {
  el('modal-account')?.classList.add('hidden');
  trackEvent('logout');
  setAnalyticsUser(null);
  await signOut(auth);
  window.location.href = '/';
});

el('btn-delete-account')?.addEventListener('click', () => {
  el('modal-account')?.classList.add('hidden');
  if (el('input-delete-confirm')) el('input-delete-confirm').value = '';
  el('modal-delete-account')?.classList.remove('hidden');
});

el('form-delete-account')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  setFeedback('delete-account-feedback', '');
  const typed = String(el('input-delete-confirm')?.value || '').trim().toUpperCase();
  if (typed !== 'DELETE') {
    setFeedback('delete-account-feedback', 'Type DELETE in all caps to confirm.', 'error');
    return;
  }
  const btn = el('btn-confirm-delete-account');
  const orig = btn.textContent;
  try {
    btn.disabled = true;
    btn.textContent = 'Deleting...';
    await api('/api/me', { method: 'DELETE' });
    trackEvent('account_deleted');
    try {
      Object.keys(localStorage)
        .filter((k) => k.startsWith('tv_shot_'))
        .forEach((k) => localStorage.removeItem(k));
    } catch {}
    el('modal-delete-account')?.classList.add('hidden');
    setAnalyticsUser(null);
    await signOut(auth);
    toast('Account and personal data deleted.');
    window.location.href = '/';
  } catch (err) {
    setFeedback('delete-account-feedback', err.message || 'Failed to delete account', 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
});

let renamingHouseholdSlug = null;

function openHouseholdsModal() {
  renamingHouseholdSlug = null;
  renderHouseholdsModal(activeHousehold?.slug);
  el('form-rename-household')?.classList.add('hidden');
  setFeedback('rename-hh-feedback', '');
  el('modal-households')?.classList.remove('hidden');
}

el('btn-switch-household')?.addEventListener('click', openHouseholdsModal);

el('btn-account-households')?.addEventListener('click', () => {
  el('modal-account')?.classList.add('hidden');
  openHouseholdsModal();
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('.hh-more-btn') && !e.target.closest('.hh-menu-popover')) {
    closeHouseholdMenus();
  }
});

el('households-list')?.addEventListener('click', async (e) => {
  const toggleBtn = e.target.closest('[data-hh-menu-toggle]');
  if (toggleBtn) {
    e.stopPropagation();
    const row = toggleBtn.closest('.hh-option-row');
    const menu = row?.querySelector('.hh-menu-popover');
    const isOpen = menu && !menu.classList.contains('hidden');
    closeHouseholdMenus();
    if (menu && !isOpen) {
      menu.classList.remove('hidden');
      toggleBtn.setAttribute('aria-expanded', 'true');
    }
    return;
  }

  const renameBtn = e.target.closest('[data-rename-hh]');
  if (renameBtn) {
    closeHouseholdMenus();
    renamingHouseholdSlug = renameBtn.dataset.renameHh;
    const hhName = renameBtn.dataset.hhName || '';
    if (el('rename-hh-label')) el('rename-hh-label').textContent = `Rename "${hhName}"`;
    if (el('input-household-name')) el('input-household-name').value = hhName;
    setFeedback('rename-hh-feedback', '');
    el('form-rename-household')?.classList.remove('hidden');
    setTimeout(() => {
      const input = el('input-household-name');
      input?.focus();
      input?.select();
    }, 30);
    return;
  }

  const leaveBtn = e.target.closest('[data-leave-hh]');
  if (leaveBtn) {
    closeHouseholdMenus();
    const slug = leaveBtn.dataset.leaveHh;
    const hhName = leaveBtn.dataset.hhName || 'this household';
    if (!slug) return;
    pendingLeaveHouseholdSlug = slug;
    if (el('leave-hh-title')) el('leave-hh-title').textContent = `Leave "${hhName}"?`;
    if (el('leave-hh-risk')) {
      const isSoloActive = slug === activeHousehold?.slug && latestMembersCount <= 1;
      const isSharedActive = slug === activeHousehold?.slug && latestMembersCount > 1;
      el('leave-hh-risk').textContent = isSoloActive
        ? 'You are the only member. Leaving will permanently delete this household and unpair all devices.'
        : isSharedActive
          ? 'You will lose access to this household and its devices. Ownership will transfer to another member.'
          : 'You will lose access to this household. If no members remain, it will be permanently deleted along with all paired devices.';
    }
    setFeedback('leave-hh-feedback', '');
    el('modal-leave-household')?.classList.remove('hidden');
    return;
  }

  const btn = e.target.closest('[data-switch-slug]');
  if (!btn) return;
  const slug = btn.dataset.switchSlug;
  el('modal-households')?.classList.add('hidden');
  if (slug && slug !== activeHousehold?.slug) {
    trackEvent('household_switched');
    openHousehold(slug);
  }
});

let pendingLeaveHouseholdSlug = null;

el('btn-confirm-leave-hh')?.addEventListener('click', async () => {
  const slug = pendingLeaveHouseholdSlug;
  if (!slug) return;
  const btn = el('btn-confirm-leave-hh');
  const orig = btn?.textContent || 'Leave Household';
  setFeedback('leave-hh-feedback', '');
  try {
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Leaving…';
    }
    await api(`/api/households/${encodeURIComponent(slug)}/leave`, { method: 'POST' });
    trackEvent('household_left');
    pendingLeaveHouseholdSlug = null;
    el('modal-leave-household')?.classList.add('hidden');
    if (slug === activeHousehold?.slug) {
      el('modal-households')?.classList.add('hidden');
      if (ws) {
        ws.close();
        ws = null;
      }
      activeHousehold = null;
      tvs = [];
      window.history.replaceState({}, '', '/');
      await loadBootstrap();
    } else {
      households = households.filter((h) => h.slug !== slug);
      renderHouseholdsModal(activeHousehold?.slug);
    }
    toast('Left household');
  } catch (err) {
    setFeedback('leave-hh-feedback', err.message || 'Failed to leave household', 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = orig;
    }
  }
});

el('btn-modal-add-household')?.addEventListener('click', () => {
  el('modal-households')?.classList.add('hidden');
  showView('view-create-household');
});

el('btn-recheck-invites')?.addEventListener('click', async () => {
  setFeedback('join-invite-feedback', '');
  try {
    await loadBootstrap();
    if (households.length === 0) {
      setFeedback('join-invite-feedback', 'No pending email invite found for your Google email yet.', 'error');
    }
  } catch (err) {
    setFeedback('join-invite-feedback', err.message || 'Failed to check invites', 'error');
  }
});

function toSlug(val) {
  return String(val || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
}

let hhSlugEdited = false;

el('input-hh-name')?.addEventListener('input', (e) => {
  if (hhSlugEdited) return;
  const slugEl = el('input-hh-slug');
  if (slugEl) slugEl.value = toSlug(e.target.value);
});

el('input-hh-slug')?.addEventListener('input', (e) => {
  const cleaned = toSlug(e.target.value);
  hhSlugEdited = cleaned.length > 0;
});

el('form-create-household').addEventListener('submit', async (e) => {
  e.preventDefault();
  setFeedback('create-hh-feedback', '');
  try {
    const name = el('input-hh-name').value.trim();
    const slug = el('input-hh-slug').value.trim();
    const created = await api('/api/households', {
      method: 'POST',
      body: JSON.stringify({ name, slug })
    });
    hhSlugEdited = false;
    households.push(created);
    trackEvent('household_created', { source: households.length === 1 ? 'onboarding' : 'modal' });
    await openHousehold(created.slug);
    toast('Household created!');
    openPendingPairModalIfPresent();
  } catch (err) {
    setFeedback('create-hh-feedback', err.message || 'Failed to create household', 'error');
  }
});

document.querySelectorAll('.setup-tab[data-onboarding-tab]').forEach((tab) => {
  tab.addEventListener('click', () => {
    const target = tab.dataset.onboardingTab;
    document.querySelectorAll('.setup-tab[data-onboarding-tab]').forEach((t) => {
      t.classList.toggle('active', t.dataset.onboardingTab === target);
    });
    el('form-create-household')?.classList.toggle('hidden', target !== 'create');
    el('panel-join-household')?.classList.toggle('hidden', target !== 'join');
  });
});

el('form-join-pin')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  setFeedback('join-pin-feedback', '');
  try {
    const slug = el('input-join-slug').value.trim();
    const pin = el('input-join-pin').value.replace(/\D/g, '').slice(0, 4);
    const res = await api('/api/households/join-by-pin', {
      method: 'POST',
      body: JSON.stringify({ slug, pin })
    });
    trackEvent('household_joined', { method: 'pin' });
    el('input-join-pin').value = '';
    setFeedback('join-pin-feedback', `✓ Joined ${res.name}!`, 'success');
    await loadBootstrap();
  } catch (err) {
    setFeedback('join-pin-feedback', err.message || 'Failed to join household', 'error');
  }
});

el('form-join-invite')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  setFeedback('join-invite-feedback', '');
  try {
    const raw = el('input-join-invite').value.trim();
    const match = raw.match(/inv_[A-Za-z0-9_-]+/);
    const token = match ? match[0] : raw.replace(/^.*\/invite\//, '').split(/[?#]/)[0].trim();
    if (!token) {
      setFeedback('join-invite-feedback', 'Enter a valid invite link or token.', 'error');
      return;
    }
    const res = await api(`/api/invites/${encodeURIComponent(token)}/accept`, { method: 'POST' });
    trackEvent('household_joined', { method: 'invite_link' });
    el('input-join-invite').value = '';
    setFeedback('join-invite-feedback', `✓ Joined ${res.name}!`, 'success');
    await loadBootstrap();
  } catch (err) {
    setFeedback('join-invite-feedback', err.message || 'Invalid or expired invite', 'error');
  }
});

el('btn-dismiss-partner')?.addEventListener('click', () => {
  try { localStorage.setItem('tv_partner_share_dismissed', '1'); } catch {}
  updatePartnerShareVisibility();
});

el('btn-share-partner')?.addEventListener('click', async () => {
  if (!activeHousehold) return;
  if (!isLifetimeHousehold()) {
    openCheckoutModal('lifetime', 'Co-parent sharing is a Family Lifetime feature. Upgrade once to invite your partner.');
    return;
  }
  const btn = el('btn-share-partner');
  const orig = btn?.textContent || 'Invite';
  try {
    if (btn) { btn.disabled = true; btn.textContent = 'Creating…'; }
    const res = await api(`/api/households/${encodeURIComponent(activeHousehold.slug)}/invites`, {
      method: 'POST',
      body: JSON.stringify({})
    });
    const url = res.inviteUrl;
    if (navigator.share) {
      await navigator.share({
        title: `${activeHousehold.name} • Screen Time Control`,
        text: `Join our ${activeHousehold.name} household to manage TV & phone screen time:`,
        url
      });
    } else {
      await navigator.clipboard?.writeText(url);
      toast('Invite link copied!');
    }
  } catch (err) {
    if (err?.name !== 'AbortError') toast(err?.message || 'Could not create invite');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = orig; }
  }
});

el('btn-open-add-tv').addEventListener('click', () => {
  if (!isLifetimeHousehold() && tvs.length >= 1) {
    openCheckoutModal('lifetime', 'Free plan includes 1 device. Upgrade to Family Lifetime for unlimited TVs & phones.');
    return;
  }
  trackEvent('pair_modal_opened', { source: 'header' });
  setAddDeviceModalMode('manual');
  setPairCodeValue('');
  resetPairFeedback();
  el('modal-add-tv').classList.remove('hidden');
  setTimeout(() => getPairOtpBoxes()[0]?.focus(), 40);
});
el('btn-empty-add-tv').addEventListener('click', () => {
  trackEvent('pair_modal_opened', { source: 'empty_state' });
  setAddDeviceModalMode('manual');
  setPairCodeValue('');
  resetPairFeedback();
  el('modal-add-tv').classList.remove('hidden');
  setTimeout(() => getPairOtpBoxes()[0]?.focus(), 40);
});
el('btn-open-setup-guide')?.addEventListener('click', () => {
  trackEvent('setup_guide_opened', { source: 'dashboard' });
  el('modal-setup-guide').classList.remove('hidden');
});
el('btn-empty-guide')?.addEventListener('click', () => {
  trackEvent('setup_guide_opened', { source: 'empty_state' });
  el('modal-setup-guide').classList.remove('hidden');
});
el('btn-add-modal-guide')?.addEventListener('click', () => {
  el('modal-add-tv').classList.add('hidden');
  trackEvent('setup_guide_opened', { source: 'pair_modal' });
  el('modal-setup-guide').classList.remove('hidden');
});
el('btn-setup-to-add')?.addEventListener('click', () => {
  el('modal-setup-guide').classList.add('hidden');
  if (!isLifetimeHousehold() && tvs.length >= 1) {
    openCheckoutModal('lifetime', 'Free plan includes 1 device. Upgrade to Family Lifetime for unlimited TVs & phones.');
    return;
  }
  trackEvent('pair_modal_opened', { source: 'setup_guide' });
  setAddDeviceModalMode('manual');
  setPairCodeValue('');
  resetPairFeedback();
  el('modal-add-tv').classList.remove('hidden');
  setTimeout(() => getPairOtpBoxes()[0]?.focus(), 40);
});
document.querySelectorAll('.setup-tab[data-setup-tab]').forEach((tab) => {
  tab.addEventListener('click', () => {
    const target = tab.dataset.setupTab;
    trackEvent('setup_guide_tab_switched', { device_type: target });
    document.querySelectorAll('.setup-tab[data-setup-tab]').forEach((t) => {
      t.classList.toggle('active', t.dataset.setupTab === target);
    });
    el('setup-panel-tv')?.classList.toggle('hidden', target !== 'tv');
    el('setup-panel-phone')?.classList.toggle('hidden', target !== 'phone');
  });
});
document.querySelectorAll('.setup-tab[data-family-tab]').forEach((tab) => {
  tab.addEventListener('click', () => {
    const target = tab.dataset.familyTab;
    trackEvent('family_tab_switched', { tab: target });
    document.querySelectorAll('.setup-tab[data-family-tab]').forEach((t) => {
      t.classList.toggle('active', t.dataset.familyTab === target);
    });
    el('family-panel-members')?.classList.toggle('hidden', target !== 'members');
    el('family-panel-settings')?.classList.toggle('hidden', target !== 'settings');
  });
});

el('btn-members').addEventListener('click', () => {
  el('modal-account')?.classList.add('hidden');
  trackEvent('family_modal_opened');
  el('modal-family').classList.remove('hidden');
});
el('btn-open-support')?.addEventListener('click', () => {
  el('modal-account')?.classList.add('hidden');
  trackEvent('support_modal_opened');
  if (currentUser?.email) {
    el('input-support-email').value = currentUser.email;
  }
  el('modal-support').classList.remove('hidden');
});

document.querySelectorAll('[data-contact-form]').forEach((form) => {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = form.querySelector('button[type="submit"]');
    const successBox = form.querySelector('[data-contact-success]');
    const emailInput = form.querySelector('[name="email"]');
    const msgInput = form.querySelector('[name="message"]');
    const origLabel = btn.textContent;

    try {
      btn.disabled = true;
      btn.textContent = 'Sending...';
      successBox?.classList.add('hidden');

      const topic = form.querySelector('[name="topic"]')?.value || 'support';
      const res = await fetch('/api/contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: emailInput.value.trim(),
          message: msgInput.value.trim(),
          topic
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to send message');

      msgInput.value = '';
      successBox?.classList.remove('hidden');
      trackEvent('support_message_sent', { source: form.id === 'form-contact-landing' ? 'landing' : 'modal' });
      toast('Support message sent!');
    } catch (err) {
      toast(err.message || 'Failed to send message');
    } finally {
      btn.disabled = false;
      btn.textContent = origLabel;
    }
  });
});

el('btn-cancel-rename-household')?.addEventListener('click', () => {
  renamingHouseholdSlug = null;
  el('form-rename-household')?.classList.add('hidden');
  setFeedback('rename-hh-feedback', '');
});

document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (btn.dataset.close === 'modal-add-tv') stopQrScanner();
    el(btn.dataset.close).classList.add('hidden');
  });
});

function setSelectedDeviceType(type) {
  const val = type === 'phone' ? 'phone' : 'tv';
  const hidden = el('input-device-type');
  if (hidden) hidden.value = val;
  document.querySelectorAll('.setup-tab[data-device-type]').forEach((b) => {
    b.classList.toggle('active', b.dataset.deviceType === val);
  });
}

document.querySelectorAll('.setup-tab[data-device-type]').forEach((btn) => {
  btn.addEventListener('click', () => setSelectedDeviceType(btn.dataset.deviceType));
});

function formatPairCode(raw) {
  const digits = String(raw || '').replace(/\D/g, '').slice(0, 6);
  return digits.length > 3 ? `${digits.slice(0, 3)}-${digits.slice(3)}` : digits;
}

function getPairOtpBoxes() {
  return Array.from(document.querySelectorAll('#pair-otp-group .otp-box'));
}

function syncHiddenPairCode() {
  const digits = getPairOtpBoxes().map((b) => b.value.replace(/\D/g, '')).join('');
  if (el('input-pair-code')) {
    el('input-pair-code').value = digits ? formatPairCode(digits) : '';
  }
  getPairOtpBoxes().forEach((b) => b.classList.toggle('has-value', Boolean(b.value)));
}

function setPairCodeValue(raw) {
  const digits = String(raw || '').replace(/\D/g, '').slice(0, 6);
  const boxes = getPairOtpBoxes();
  boxes.forEach((box, idx) => {
    box.value = digits[idx] || '';
    box.classList.toggle('has-value', Boolean(box.value));
  });
  if (el('input-pair-code')) {
    el('input-pair-code').value = digits ? formatPairCode(digits) : '';
  }
}

function resetPairFeedback() {
  const fb = el('pair-feedback');
  if (fb) {
    fb.textContent = '';
    fb.className = 'inline-feedback hidden';
  }
  el('pair-otp-group')?.classList.remove('is-error');
}

getPairOtpBoxes().forEach((box, idx, boxes) => {
  box.addEventListener('focus', () => box.select());

  box.addEventListener('input', (e) => {
    resetPairFeedback();
    const digits = String(box.value || '').replace(/\D/g, '');
    if (digits.length > 1) {
      // Handle multi-digit paste or OS one-time-code autofill
      const start = digits.length >= 6 ? 0 : idx;
      digits.slice(0, 6 - start).split('').forEach((d, offset) => {
        if (boxes[start + offset]) boxes[start + offset].value = d;
      });
      syncHiddenPairCode();
      const nextIdx = Math.min(5, start + digits.length);
      boxes[nextIdx]?.focus();
      return;
    }
    box.value = digits;
    syncHiddenPairCode();
    if (digits && idx < boxes.length - 1) {
      boxes[idx + 1].focus();
    }
  });

  box.addEventListener('keydown', (e) => {
    if (e.key === 'Backspace') {
      if (box.value) {
        box.value = '';
        syncHiddenPairCode();
        e.preventDefault();
      } else if (idx > 0) {
        boxes[idx - 1].value = '';
        syncHiddenPairCode();
        boxes[idx - 1].focus();
        e.preventDefault();
      }
    } else if (e.key === 'ArrowLeft' && idx > 0) {
      e.preventDefault();
      boxes[idx - 1].focus();
    } else if (e.key === 'ArrowRight' && idx < boxes.length - 1) {
      e.preventDefault();
      boxes[idx + 1].focus();
    }
  });

  box.addEventListener('paste', (e) => {
    const pasted = (e.clipboardData || window.clipboardData)?.getData('text') || '';
    const digits = pasted.replace(/\D/g, '');
    if (!digits) return;
    e.preventDefault();
    resetPairFeedback();
    const start = digits.length >= 6 ? 0 : idx;
    digits.slice(0, 6 - start).split('').forEach((d, offset) => {
      if (boxes[start + offset]) boxes[start + offset].value = d;
    });
    syncHiddenPairCode();
    const focusIdx = Math.min(5, start + digits.length - 1);
    boxes[focusIdx]?.focus();
  });
});

// ── QR Code Scanner (BarcodeDetector + jsQR fallback) ──
let qrStream = null;
let qrTimer = null;
let qrRearCameras = [];
let qrActiveCameraIdx = 0;
let qrCurrentZoom = 1;
let qrZoomCaps = null;

function stopQrScanner() {
  if (qrTimer) {
    clearTimeout(qrTimer);
    qrTimer = null;
  }
  if (qrStream) {
    qrStream.getTracks().forEach((t) => t.stop());
    qrStream = null;
  }
  qrZoomCaps = null;
  qrCurrentZoom = 1;
  const video = el('qr-video');
  if (video) video.srcObject = null;
  el('qr-scanner-box')?.classList.add('hidden');
  el('btn-switch-camera')?.classList.add('hidden');
  el('qr-zoom-bar')?.classList.add('hidden');
}

function setCameraZoom(zoomLevel) {
  const track = qrStream?.getVideoTracks?.()[0];
  if (!track || !qrZoomCaps) return;
  const clamped = Math.min(qrZoomCaps.max, Math.max(qrZoomCaps.min, zoomLevel));
  qrCurrentZoom = clamped;
  track.applyConstraints({ advanced: [{ zoom: clamped }] }).catch(() => {});
  document.querySelectorAll('.qr-zoom-btn').forEach((btn) => {
    const z = Number(btn.dataset.zoom);
    btn.classList.toggle('active', Math.abs(z - clamped) < 0.35);
  });
}

function setupCameraZoom(track) {
  const bar = el('qr-zoom-bar');
  if (!track?.getCapabilities || !bar) return;
  try {
    const caps = track.getCapabilities();
    if (caps.zoom && caps.zoom.max > caps.zoom.min) {
      qrZoomCaps = caps.zoom;
      qrCurrentZoom = Math.min(caps.zoom.max, Math.max(caps.zoom.min, 1));
      bar.classList.remove('hidden');
      bar.querySelectorAll('.qr-zoom-btn').forEach((btn) => {
        const z = Number(btn.dataset.zoom);
        btn.classList.toggle('hidden', z > caps.zoom.max + 0.1 || z < caps.zoom.min - 0.1);
        btn.classList.toggle('active', z === 1);
      });
    } else {
      qrZoomCaps = null;
      bar.classList.add('hidden');
    }
  } catch {
    qrZoomCaps = null;
    bar.classList.add('hidden');
  }
}

function applyCameraFocusConstraints(track, mode = 'continuous') {
  if (!track?.getCapabilities || !track.applyConstraints) return false;
  try {
    const caps = track.getCapabilities();
    const adv = {};
    if (Array.isArray(caps.focusMode) && caps.focusMode.includes(mode)) {
      adv.focusMode = mode;
    }
    if (Array.isArray(caps.exposureMode) && caps.exposureMode.includes('continuous')) {
      adv.exposureMode = 'continuous';
    }
    if (Array.isArray(caps.whiteBalanceMode) && caps.whiteBalanceMode.includes('continuous')) {
      adv.whiteBalanceMode = 'continuous';
    }
    if (Object.keys(adv).length > 0) {
      track.applyConstraints({ advanced: [adv] }).catch(() => {});
    }
    return Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous');
  } catch {
    return false;
  }
}

async function openRearCameraStream(deviceId = null) {
  const videoConstraints = deviceId
    ? { deviceId: { exact: deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } }
    : { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } };
  const stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints, audio: false });
  const track = stream.getVideoTracks()[0];
  const hasAf = applyCameraFocusConstraints(track, 'continuous');
  return { stream, track, hasAf };
}

async function startBestRearCamera() {
  let { stream, track, hasAf } = await openRearCameraStream(null);
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const allVideo = devices.filter((d) => d.kind === 'videoinput');
    const rear = allVideo.filter((d) => !/front|user|selfie/i.test(d.label || ''));
    qrRearCameras = rear.length > 0 ? rear : allVideo;

    const currentId = track?.getSettings?.().deviceId;
    const currentIdx = qrRearCameras.findIndex((d) => d.deviceId === currentId);
    qrActiveCameraIdx = currentIdx >= 0 ? currentIdx : 0;

    // On multi-lens Android phones, facingMode:'environment' often picks a fixed-focus wide/macro lens.
    // If current lens lacks continuous autofocus (or isn't camera2 0), probe other rear lenses.
    if (qrRearCameras.length > 1 && (!hasAf || (track?.label && !/camera2\s*0\b/i.test(track.label)))) {
      const candidates = qrRearCameras
        .map((d, i) => ({ d, i }))
        .filter(({ d }) => d.deviceId !== currentId)
        .sort((a, b) => (/camera2\s*0\b/i.test(b.d.label) ? 1 : 0) - (/camera2\s*0\b/i.test(a.d.label) ? 1 : 0));

      for (const { d, i } of candidates) {
        try {
          const probe = await openRearCameraStream(d.deviceId);
          if (probe.hasAf || !hasAf) {
            stream.getTracks().forEach((t) => t.stop());
            stream = probe.stream;
            track = probe.track;
            hasAf = probe.hasAf;
            qrActiveCameraIdx = i;
            break;
          } else {
            probe.stream.getTracks().forEach((t) => t.stop());
          }
        } catch {}
      }
    }
    el('btn-switch-camera')?.classList.toggle('hidden', qrRearCameras.length <= 1);
  } catch {}
  return stream;
}

function handleScannedQrText(raw) {
  const text = String(raw || '').trim();
  let code = '';
  let type = null;

  try {
    const u = new URL(text);
    const p = u.searchParams.get('pair');
    const t = u.searchParams.get('type');
    if (p) code = p.replace(/\D/g, '').slice(0, 6);
    if (t === 'phone' || t === 'tv') type = t;
  } catch {
    const digits = text.replace(/\D/g, '');
    if (digits.length === 6) code = digits;
  }

  if (code.length !== 6) return false;

  stopQrScanner();
  api(`/api/tvs/pair-check?code=${encodeURIComponent(code)}`)
    .then((check) => {
      const resolvedType = check?.deviceType === 'phone' || check?.deviceType === 'tv'
        ? check.deviceType
        : (type || 'tv');
      const formatted = formatPairCode(code);
      setPairCodeValue(formatted);
      setSelectedDeviceType(resolvedType);
      setAddDeviceModalMode('qr', formatted, resolvedType);
      el('modal-add-tv').classList.remove('hidden');
      trackEvent('qr_scanner_detected', { device_type: resolvedType });
    })
    .catch((err) => {
      el('modal-add-tv').classList.add('hidden');
      toast(err?.message || 'This QR code has expired. Refresh the code on your TV and scan again.');
    });
  return true;
}

async function ensureJsQr() {
  if (window.jsQR) return window.jsQR;
  await new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.min.js';
    s.onload = resolve;
    s.onerror = reject;
    document.head.appendChild(s);
  });
  return window.jsQR;
}

el('btn-scan-qr')?.addEventListener('click', async () => {
  if (!navigator.mediaDevices?.getUserMedia) {
    toast('Camera scanning not supported in this browser. Enter the 6-digit code instead.');
    return;
  }
  try {
    trackEvent('qr_scanner_started');
    qrStream = await startBestRearCamera();
    const video = el('qr-video');
    video.srcObject = qrStream;
    await video.play();
    setupCameraZoom(qrStream.getVideoTracks()[0]);
    el('qr-scanner-box')?.classList.remove('hidden');

    const detector = typeof window.BarcodeDetector === 'function'
      ? new window.BarcodeDetector({ formats: ['qr_code'] })
      : null;
    const jsQrFn = detector ? null : await ensureJsQr().catch(() => null);
    const canvas = el('qr-canvas');
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });

    const scanFrame = async () => {
      if (!qrStream) return;
      try {
        if (video.readyState >= 2 && video.videoWidth > 0) {
          if (detector) {
            const codes = await detector.detect(video);
            if (codes.length > 0 && handleScannedQrText(codes[0].rawValue)) return;
          }
          if (ctx && canvas) {
            const vw = video.videoWidth;
            const vh = video.videoHeight;
            const crop = Math.round(Math.min(vw, vh) * 0.65);
            const sx = Math.round((vw - crop) / 2);
            const sy = Math.round((vh - crop) / 2);
            const target = Math.min(crop, 800);
            canvas.width = target;
            canvas.height = target;
            ctx.drawImage(video, sx, sy, crop, crop, 0, 0, target, target);
            if (detector) {
              const croppedCodes = await detector.detect(canvas);
              if (croppedCodes.length > 0 && handleScannedQrText(croppedCodes[0].rawValue)) return;
            } else if (jsQrFn) {
              const img = ctx.getImageData(0, 0, target, target);
              const hit = jsQrFn(img.data, img.width, img.height);
              if (hit?.data && handleScannedQrText(hit.data)) return;
            }
          }
        }
      } catch {}
      qrTimer = setTimeout(scanFrame, 200);
    };
    scanFrame();
  } catch (err) {
    stopQrScanner();
    trackEvent('qr_scanner_error', { reason: err?.name || 'denied' });
    toast(err?.message || 'Camera permission denied');
  }
});

el('qr-video')?.addEventListener('click', () => {
  const track = qrStream?.getVideoTracks?.()[0];
  if (!track) return;
  applyCameraFocusConstraints(track, 'single-shot');
  setTimeout(() => applyCameraFocusConstraints(track, 'continuous'), 600);
});

el('qr-zoom-bar')?.addEventListener('click', (e) => {
  const btn = e.target.closest('.qr-zoom-btn');
  if (!btn) return;
  const z = Number(btn.dataset.zoom);
  if (Number.isFinite(z)) setCameraZoom(z);
});

let pinchStartDist = 0;
let pinchStartZoom = 1;
const qrScannerBox = el('qr-scanner-box');
qrScannerBox?.addEventListener('touchstart', (e) => {
  if (e.touches.length === 2 && qrZoomCaps) {
    e.preventDefault();
    const dx = e.touches[0].clientX - e.touches[1].clientX;
    const dy = e.touches[0].clientY - e.touches[1].clientY;
    pinchStartDist = Math.hypot(dx, dy);
    pinchStartZoom = qrCurrentZoom;
  }
}, { passive: false });
qrScannerBox?.addEventListener('touchmove', (e) => {
  if (e.touches.length === 2 && qrZoomCaps && pinchStartDist > 0) {
    e.preventDefault();
    const dx = e.touches[0].clientX - e.touches[1].clientX;
    const dy = e.touches[0].clientY - e.touches[1].clientY;
    const dist = Math.hypot(dx, dy);
    const scale = dist / pinchStartDist;
    setCameraZoom(pinchStartZoom * scale);
  }
}, { passive: false });

el('btn-switch-camera')?.addEventListener('click', async () => {
  if (qrRearCameras.length <= 1) return;
  qrActiveCameraIdx = (qrActiveCameraIdx + 1) % qrRearCameras.length;
  const nextCam = qrRearCameras[qrActiveCameraIdx];
  try {
    const oldStream = qrStream;
    const { stream, track } = await openRearCameraStream(nextCam.deviceId);
    qrStream = stream;
    setupCameraZoom(track);
    const video = el('qr-video');
    if (video) {
      video.srcObject = qrStream;
      await video.play();
    }
    oldStream?.getTracks().forEach((t) => t.stop());
  } catch (err) {
    toast(err?.message || 'Could not switch camera');
  }
});

el('btn-stop-qr')?.addEventListener('click', stopQrScanner);

el('form-add-tv').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fb = el('pair-feedback');
  const btn = el('btn-pair-submit');
  const orig = btn?.textContent || 'Pair Device';
  resetPairFeedback();
  try {
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Pairing…';
    }
    const code = el('input-pair-code').value;
    if (String(code || '').replace(/\D/g, '').length !== 6) {
      if (fb) {
        fb.textContent = 'Enter the 6-digit pairing code shown on your device.';
        fb.className = 'inline-feedback is-error';
      }
      el('pair-otp-group')?.classList.add('is-error');
      const firstEmpty = getPairOtpBoxes().find((b) => !b.value) || getPairOtpBoxes()[0];
      firstEmpty?.focus();
      return;
    }
    const name = el('input-tv-name').value.trim();
    const res = await api('/api/tvs/pair', {
      method: 'POST',
      body: JSON.stringify({ code, name, householdSlug: activeHousehold.slug })
    });
    trackEvent('device_paired', { device_type: res?.tv?.deviceType || 'tv' });
    if (fb) {
      fb.textContent = `✓ ${name} paired!`;
      fb.className = 'inline-feedback is-success';
    }
    await new Promise((r) => setTimeout(r, 450));
    el('modal-add-tv').classList.add('hidden');
    resetPairFeedback();
    setPairCodeValue('');
    el('input-tv-name').value = '';
    setAddDeviceModalMode('manual');
    await openHousehold(activeHousehold.slug);
    toast(`${name} paired!`);
    maybeRequestNotificationsOnce();
  } catch (err) {
    if (fb) {
      fb.textContent = err.message || 'Failed to pair device';
      fb.className = 'inline-feedback is-error';
    }
    el('pair-otp-group')?.classList.add('is-error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = orig;
    }
  }
});

el('btn-invite-submit')?.addEventListener('click', (e) => {
  if (!isLifetimeHousehold()) {
    e.preventDefault();
    el('modal-family')?.classList.add('hidden');
    openCheckoutModal('lifetime', 'Co-parent sharing is a Family Lifetime feature. Upgrade once to invite your partner.');
  }
});

el('form-invite').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!isLifetimeHousehold()) {
    el('modal-family')?.classList.add('hidden');
    openCheckoutModal('lifetime', 'Co-parent sharing is a Family Lifetime feature. Upgrade once to invite your partner.');
    return;
  }
  setFeedback('invite-feedback', '');
  try {
    const email = el('input-invite-email').value.trim();
    const res = await api(`/api/households/${encodeURIComponent(activeHousehold.slug)}/invites`, {
      method: 'POST',
      body: JSON.stringify({ email })
    });
    el('input-invite-email').value = '';
    el('invite-url-output').value = res.inviteUrl;
    const banner = el('invite-status-banner');
    if (banner) {
      banner.textContent = res.addedImmediately
        ? `✓ ${email} added to ${activeHousehold.name}!`
        : `✓ ${email} invited! Just tell them to open tv.playz.id and sign in with Google (or share the link below).`;
    }
    el('invite-result-box').classList.remove('hidden');
    trackEvent('partner_invited', {
      method: email ? 'email' : 'link',
      added_immediately: Boolean(res.addedImmediately)
    });
    await openHousehold(activeHousehold.slug);
  } catch (err) {
    setFeedback('invite-feedback', err.message || 'Failed to invite partner', 'error');
  }
});

el('family-members-list')?.addEventListener('click', async (e) => {
  const removeBtn = e.target.closest('[data-remove-member]');
  if (removeBtn && activeHousehold) {
    const uid = removeBtn.dataset.removeMember;
    const name = removeBtn.dataset.memberName || 'this member';
    if (!confirm(`Remove ${name} from "${activeHousehold.name}"?`)) return;
    try {
      await api(`/api/households/${encodeURIComponent(activeHousehold.slug)}/members/${encodeURIComponent(uid)}`, {
        method: 'DELETE'
      });
      await openHousehold(activeHousehold.slug);
      toast('Member removed');
    } catch (err) {
      toast(err.message);
    }
    return;
  }

  const btn = e.target.closest('[data-revoke-invite]');
  if (!btn || !activeHousehold) return;
  try {
    await api(`/api/households/${encodeURIComponent(activeHousehold.slug)}/invites/${encodeURIComponent(btn.dataset.revokeInvite)}`, {
      method: 'DELETE'
    });
    await openHousehold(activeHousehold.slug);
    toast('Invite revoked');
  } catch (err) {
    toast(err.message);
  }
});

el('btn-copy-invite').addEventListener('click', async () => {
  await navigator.clipboard.writeText(el('invite-url-output').value);
  trackEvent('invite_link_copied');
  const btn = el('btn-copy-invite');
  const orig = btn.textContent;
  btn.textContent = 'Copied!';
  setTimeout(() => { btn.textContent = orig; }, 1400);
});

el('btn-share-invite')?.addEventListener('click', async () => {
  const url = el('invite-url-output').value;
  if (!url) return;
  const text = `Join "${activeHousehold?.name || 'our'}" Screen Time Control household to manage our TVs & devices together:`;
  if (typeof navigator.share === 'function') {
    try {
      await navigator.share({ title: 'Join Family Household', text, url });
      trackEvent('invite_link_shared', { method: 'web_share' });
      return;
    } catch (err) {
      if (err?.name === 'AbortError') return;
    }
  }
  trackEvent('invite_link_shared', { method: 'whatsapp' });
  window.open(`https://wa.me/?text=${encodeURIComponent(`${text} ${url}`)}`, '_blank', 'noopener,noreferrer');
});

let activeSheetTvId = null;

async function handleTvAction(action, tvId) {
  try {
    if (action === 'approve-time') {
      await api(`/api/tvs/${encodeURIComponent(tvId)}/control`, {
        method: 'POST',
        body: JSON.stringify({ action: 'approve_time', minutes: 15 })
      });
      await openHousehold(activeHousehold.slug);
      toast('Added 15 minutes!');
      return;
    }
    if (action === 'dismiss-time') {
      await api(`/api/tvs/${encodeURIComponent(tvId)}/control`, {
        method: 'POST',
        body: JSON.stringify({ action: 'dismiss_time' })
      });
      await openHousehold(activeHousehold.slug);
      return;
    }
    if (action === 'toggle-mute') {
      const tv = tvs.find((t) => t.id === tvId);
      const nextAction = tv?.isMuted ? 'unmute' : 'mute';
      await api(`/api/tvs/${encodeURIComponent(tvId)}/control`, {
        method: 'POST',
        body: JSON.stringify({ action: nextAction })
      });
      await openHousehold(activeHousehold.slug);
      toast(nextAction === 'mute' ? 'Device muted' : 'Device unmuted');
      return;
    }
    if (action === 'sleep') {
      await api(`/api/tvs/${encodeURIComponent(tvId)}/control`, {
        method: 'POST',
        body: JSON.stringify({ action: 'sleep' })
      });
      await openHousehold(activeHousehold.slug);
      toast('Sleep / blackout sent to TV');
      return;
    }
    if (action === 'usage') {
      const tv = tvs.find((t) => t.id === tvId);
      if (el('device-usage-title')) el('device-usage-title').textContent = tv?.name || 'App Usage';
      const tabsEl = el('usage-day-tabs');
      const bodyEl = el('device-usage-body');
      tabsEl?.classList.add('hidden');
      if (bodyEl) bodyEl.innerHTML = '<div class="device-log-row"><span class="device-log-text muted">Loading…</span></div>';
      el('modal-device-usage')?.classList.remove('hidden');

      const res = await api(`/api/tvs/${encodeURIComponent(tvId)}/usage`);
      const days = res.days || [];
      if (!days.length) {
        if (bodyEl) {
          bodyEl.innerHTML = `
            <div class="usage-summary-card">
              <span class="usage-summary-label">No app usage recorded yet</span>
              <span class="usage-summary-total">0m</span>
            </div>
            <p class="muted" style="margin:0; font-size:13px; line-height:1.5;">
              Enable <strong>Usage Access</strong> for Screen Time Control in Android Settings on this device to see which apps kids watch.
            </p>
          `;
        }
        return;
      }

      const formatUsageDur = (secs) => {
        const s = Math.max(0, Math.round(Number(secs || 0)));
        if (s < 60) return '<1m';
        const h = Math.floor(s / 3600);
        const m = Math.round((s % 3600) / 60);
        return h > 0 ? `${h}h ${m}m` : `${m}m`;
      };

      const formatDayLabel = (isoDate) => {
        const todayIso = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
        const yestIso = new Date(Date.now() - 86_400_000 - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
        if (isoDate === todayIso) return 'Today';
        if (isoDate === yestIso) return 'Yesterday';
        const d = new Date(`${isoDate}T00:00:00`);
        return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
      };

      const barColors = ['#008069', '#0ea5e9', '#f59e0b', '#6366f1', '#ec4899', '#64748b'];

      const renderDay = (idx) => {
        const day = days[idx] || days[0];
        if (tabsEl) {
          tabsEl.querySelectorAll('.usage-day-pill').forEach((p, i) => p.classList.toggle('is-active', i === idx));
        }
        const topSecs = Math.max(1, day.apps[0]?.secondsUsed || 1);
        if (bodyEl) {
          bodyEl.innerHTML = `
            <div class="usage-summary-card">
              <span class="usage-summary-label">${escapeHtml(formatDayLabel(day.date))} · Total</span>
              <span class="usage-summary-total">${escapeHtml(formatUsageDur(day.totalSeconds))}</span>
            </div>
            <div class="usage-apps-list">
              ${day.apps.map((app, i) => {
                const pct = Math.max(6, Math.round((app.secondsUsed / topSecs) * 100));
                const color = barColors[i % barColors.length];
                return `
                  <div class="usage-app-row">
                    <div class="usage-app-head">
                      <span class="usage-app-name">${escapeHtml(app.appName)}</span>
                      <span class="usage-app-dur">${escapeHtml(formatUsageDur(app.secondsUsed))}</span>
                    </div>
                    <div class="usage-bar-track">
                      <div class="usage-bar-fill" style="width:${pct}%; background:${color};"></div>
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          `;
        }
      };

      if (tabsEl) {
        tabsEl.innerHTML = days.map((d, i) => `
          <button type="button" class="usage-day-pill ${i === 0 ? 'is-active' : ''}" data-usage-day="${i}">
            ${escapeHtml(formatDayLabel(d.date))}
          </button>
        `).join('');
        tabsEl.classList.toggle('hidden', days.length <= 1);
        tabsEl.onclick = (ev) => {
          const pill = ev.target.closest('[data-usage-day]');
          if (pill) renderDay(Number(pill.dataset.usageDay));
        };
      }
      renderDay(0);
      return;
    }
    if (action === 'logs') {
      const tv = tvs.find((t) => t.id === tvId);
      if (el('device-logs-title')) el('device-logs-title').textContent = tv?.name || 'Activity Log';
      const list = el('device-logs-list');
      if (list) list.innerHTML = '<div class="device-log-row"><span class="device-log-text muted">Loading…</span></div>';
      el('modal-device-logs')?.classList.remove('hidden');
      const res = await api(`/api/tvs/${encodeURIComponent(tvId)}/logs`);
      const logs = res.logs || [];
      if (list) {
        if (logs.length === 0) {
          list.innerHTML = '<div class="device-log-row"><span class="device-log-text muted">No activity in the last 7 days.</span></div>';
        } else {
          const today = new Date();
          const yesterday = new Date(today);
          yesterday.setDate(today.getDate() - 1);
          const todayKey = today.toDateString();
          const yesterdayKey = yesterday.toDateString();

          const groups = new Map();
          for (const item of logs) {
            const d = new Date(item.createdAt);
            const dayKey = d.toDateString();
            if (!groups.has(dayKey)) {
              const label = dayKey === todayKey
                ? 'Today'
                : dayKey === yesterdayKey
                  ? 'Yesterday'
                  : d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
              groups.set(dayKey, { label, items: [] });
            }
            groups.get(dayKey).items.push(item);
          }

          list.innerHTML = Array.from(groups.values()).map((group) => `
            <div class="device-log-day-header">${escapeHtml(group.label)}</div>
            ${group.items.map((item) => {
              const timeStr = new Date(item.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
              return `
                <div class="device-log-row">
                  <span class="device-log-text"><strong>${escapeHtml(item.actorName)}</strong> ${escapeHtml(item.detail || item.action)}</span>
                  <span class="device-log-time">${escapeHtml(timeStr)}</span>
                </div>
              `;
            }).join('')}
          `).join('');
        }
      }
      return;
    }
    if (action === 'more') {
      activeSheetTvId = tvId;
      const tv = tvs.find((t) => t.id === tvId);
      el('device-actions-title').textContent = tv?.name || 'Device Options';
      if (el('sheet-mute-label')) {
        el('sheet-mute-label').textContent = tv?.isMuted ? 'Unmute' : 'Mute';
      }
      el('sheet-mute-tile')?.classList.toggle('is-active', Boolean(tv?.isMuted));
      el('device-actions-sub').textContent = tv?.deviceType === 'phone' ? 'Android Phone / Tablet' : 'Android TV / Google TV';
      el('modal-device-actions').classList.remove('hidden');
      return;
    }
    if (action === 'rename') {
      openRenameModal(tvId);
      return;
    }
    if (action === 'screenshot') {
      await openScreenshotModal(tvId);
      return;
    }
    if (action === 'schedule') {
      openScheduleModal(tvId);
      return;
    }
    if (action === 'app-rules') {
      await openAppRulesModal(tvId);
      return;
    }
    if (action === 'custom') {
      customTimerTvId = tvId;
      el('modal-custom-timer').classList.remove('hidden');
      return;
    }
    if (action === 'unpair') {
      if (!confirm('Remove this device from your household?')) return;
      await api(`/api/tvs/${encodeURIComponent(tvId)}`, { method: 'DELETE' });
      tvs = tvs.filter((t) => t.id !== tvId);
      trackEvent('device_unpaired');
      renderTvs();
      toast('Device removed');
      return;
    }

    const body = action === 'start-10'
      ? { action: 'start', minutes: 10 }
      : action === 'add-5'
        ? { action: 'add', minutes: 5 }
        : { action };

    // Tactile haptic + optimistic state update
    try { navigator.vibrate?.(10); } catch {}
    const idx = tvs.findIndex((t) => t.id === tvId);
    const prevSnapshot = idx >= 0 ? { ...tvs[idx] } : null;
    if (idx >= 0) {
      if (action === 'lock') tvs[idx].isLocked = true;
      else if (action === 'unlock') tvs[idx].isLocked = false;
      else if (action === 'pause') tvs[idx].isPaused = true;
      else if (action === 'resume') tvs[idx].isPaused = false;
      renderTvs();
    }

    try {
      const res = await api(`/api/tvs/${encodeURIComponent(tvId)}/control`, {
        method: 'POST',
        body: JSON.stringify(body)
      });
      if (idx >= 0) tvs[idx] = res.tv;
      trackEvent('tv_control_action', {
        control_action: action,
        device_type: res.tv?.deviceType || 'tv'
      });
      renderTvs();
    } catch (err) {
      if (idx >= 0 && prevSnapshot) {
        tvs[idx] = prevSnapshot;
        renderTvs();
      }
      throw err;
    }
  } catch (err) {
    toast(err.message);
  }
}

el('tv-grid').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  handleTvAction(btn.dataset.action, btn.dataset.tv);
});

const LIFETIME_SHEET_REASONS = {
  screenshot: 'Live Screen preview is a Family Lifetime feature. Upgrade once to view live TV & phone screens.',
  usage: '7-Day App Usage breakdown is a Family Lifetime feature. Upgrade once to see which apps kids watch.',
  'app-rules': 'Per-app blocking, daily app limits & Settings Guard are Family Lifetime features. Upgrade once to control individual apps.',
  logs: '7-Day Activity Log is a Family Lifetime feature. Upgrade once to view full household activity history.'
};

el('modal-device-actions')?.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-sheet-action]');
  if (!btn || !activeSheetTvId) return;
  const action = btn.dataset.sheetAction;
  const tvId = activeSheetTvId;
  el('modal-device-actions').classList.add('hidden');
  if (!isLifetimeHousehold() && LIFETIME_SHEET_REASONS[action]) {
    openCheckoutModal('lifetime', LIFETIME_SHEET_REASONS[action]);
    return;
  }
  handleTvAction(action, tvId);
});

function syncCustomTimerPresets(mins) {
  document.querySelectorAll('#timer-presets .timer-preset-pill').forEach((pill) => {
    pill.classList.toggle('active', Number(pill.dataset.mins) === Number(mins));
  });
}

el('btn-timer-minus')?.addEventListener('click', () => {
  const input = el('input-custom-minutes');
  if (!input) return;
  const next = Math.max(1, Number(input.value || 45) - 5);
  input.value = String(next);
  syncCustomTimerPresets(next);
});

el('btn-timer-plus')?.addEventListener('click', () => {
  const input = el('input-custom-minutes');
  if (!input) return;
  const next = Math.min(720, Number(input.value || 45) + 5);
  input.value = String(next);
  syncCustomTimerPresets(next);
});

el('timer-presets')?.addEventListener('click', (e) => {
  const btn = e.target.closest('.timer-preset-pill');
  if (!btn) return;
  const mins = Number(btn.dataset.mins);
  const input = el('input-custom-minutes');
  if (input && Number.isFinite(mins)) {
    input.value = String(mins);
    syncCustomTimerPresets(mins);
  }
});

el('input-custom-minutes')?.addEventListener('input', (e) => {
  syncCustomTimerPresets(e.target.value);
});

el('form-custom-timer').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!customTimerTvId) return;
  setFeedback('custom-timer-feedback', '');
  try {
    const minutes = Number(el('input-custom-minutes').value || 30);
    const res = await api(`/api/tvs/${encodeURIComponent(customTimerTvId)}/control`, {
      method: 'POST',
      body: JSON.stringify({ action: 'start', minutes })
    });
    const idx = tvs.findIndex((t) => t.id === customTimerTvId);
    if (idx >= 0) tvs[idx] = res.tv;
    el('modal-custom-timer').classList.add('hidden');
    renderTvs();
  } catch (err) {
    setFeedback('custom-timer-feedback', err.message || 'Failed to start timer', 'error');
  }
});

el('btn-refresh-screenshot')?.addEventListener('click', () => {
  if (activeScreenshotTvId) requestFreshScreenshot(activeScreenshotTvId);
});

el('btn-screenshot-lock')?.addEventListener('click', async () => {
  if (!activeScreenshotTvId) return;
  try {
    const res = await api(`/api/tvs/${encodeURIComponent(activeScreenshotTvId)}/control`, {
      method: 'POST',
      body: JSON.stringify({ action: 'lock' })
    });
    const idx = tvs.findIndex((t) => t.id === activeScreenshotTvId);
    if (idx >= 0) tvs[idx] = res.tv;
    renderTvs();
    toast('TV locked!');
  } catch (err) {
    toast(err.message);
  }
});

function getCachedScreenshot(tvId) {
  try {
    const raw = localStorage.getItem(`tv_shot_${tvId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.imageDataUrl) return parsed;
  } catch {}
  return null;
}

function cacheScreenshot(tvId, imageDataUrl, capturedAt) {
  if (!tvId || !imageDataUrl) return;
  try {
    localStorage.setItem(`tv_shot_${tvId}`, JSON.stringify({
      imageDataUrl,
      capturedAt: capturedAt || Date.now()
    }));
  } catch {}
}

function showScreenshotImage(imageDataUrl, capturedAt, tvId = activeScreenshotTvId) {
  if (tvId) cacheScreenshot(tvId, imageDataUrl, capturedAt);
  const img = el('screenshot-img');
  img.src = imageDataUrl;
  img.classList.remove('hidden');
  el('screenshot-loading').classList.add('hidden');
  if (capturedAt) {
    el('screenshot-time').textContent = `Captured at ${new Date(capturedAt).toLocaleTimeString()} (cached locally)`;
  }
}

async function requestFreshScreenshot(tvId, keepExistingPreview = false) {
  if (!keepExistingPreview) {
    el('screenshot-loading').classList.remove('hidden');
    el('screenshot-img').classList.add('hidden');
    el('screenshot-status-text').textContent = 'Requesting live screenshot from TV…';
  }
  try {
    trackEvent('screenshot_requested');
    await api(`/api/tvs/${encodeURIComponent(tvId)}/screenshot`, { method: 'POST' });
    // Poll fallback in case WS event was missed or TV uses HTTPS polling
    setTimeout(async () => {
      if (activeScreenshotTvId !== tvId) return;
      try {
        const latest = await api(`/api/tvs/${encodeURIComponent(tvId)}/screenshot`);
        if (latest.imageDataUrl) {
          showScreenshotImage(latest.imageDataUrl, latest.capturedAt, tvId);
          trackEvent('screenshot_received', { source: 'poll' });
        }
      } catch {}
    }, 3500);
  } catch (err) {
    el('screenshot-status-text').textContent = err.message || 'Failed to request screenshot';
  }
}

async function openScreenshotModal(tvId) {
  activeScreenshotTvId = tvId;
  const tv = tvs.find((t) => t.id === tvId);
  el('screenshot-tv-name').textContent = `${tv?.name || 'TV'} — Screen`;
  const cached = getCachedScreenshot(tvId);
  if (cached) {
    showScreenshotImage(cached.imageDataUrl, cached.capturedAt, tvId);
    el('screenshot-time').textContent = `Cached from ${new Date(cached.capturedAt).toLocaleTimeString()} • Refreshing…`;
  } else {
    el('screenshot-time').textContent = 'Requesting new screenshot...';
  }
  el('modal-screenshot').classList.remove('hidden');
  await requestFreshScreenshot(tvId, Boolean(cached));
}

let activeRenameTvId = null;

function openRenameModal(tvId) {
  activeRenameTvId = tvId;
  const tv = tvs.find((t) => t.id === tvId);
  el('input-rename-device').value = tv?.name || '';
  el('modal-rename').classList.remove('hidden');
  el('input-rename-device').focus();
}

el('form-rename')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!activeRenameTvId) return;
  setFeedback('rename-feedback', '');
  try {
    const name = el('input-rename-device').value.trim();
    const res = await api(`/api/tvs/${encodeURIComponent(activeRenameTvId)}/control`, {
      method: 'POST',
      body: JSON.stringify({ action: 'rename', name })
    });
    const idx = tvs.findIndex((t) => t.id === activeRenameTvId);
    if (idx >= 0) tvs[idx] = res.tv;
    trackEvent('device_renamed');
    setFeedback('rename-feedback', `✓ Renamed to "${name}"`, 'success');
    await new Promise((r) => setTimeout(r, 400));
    el('modal-rename').classList.add('hidden');
    setFeedback('rename-feedback', '');
    renderTvs();
  } catch (err) {
    setFeedback('rename-feedback', err.message || 'Failed to rename device', 'error');
  }
});

el('form-rename-household')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const targetSlug = renamingHouseholdSlug || activeHousehold?.slug;
  if (!targetSlug) return;
  setFeedback('rename-hh-feedback', '');
  try {
    const name = el('input-household-name').value.trim();
    if (!name) {
      setFeedback('rename-hh-feedback', 'Enter a household name.', 'error');
      return;
    }
    const res = await api(`/api/households/${encodeURIComponent(targetSlug)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name })
    });
    const h = households.find((item) => item.slug === targetSlug);
    if (h) h.name = res.name;
    if (activeHousehold?.slug === targetSlug) {
      activeHousehold.name = res.name;
      el('dash-hh-name').textContent = res.name;
    }
    renamingHouseholdSlug = null;
    renderHouseholdsModal(activeHousehold?.slug);
    el('form-rename-household')?.classList.add('hidden');
    setFeedback('rename-hh-feedback', '');
    toast('Household renamed!');
  } catch (err) {
    setFeedback('rename-hh-feedback', err.message || 'Failed to rename household', 'error');
  }
});

el('form-parent-pin')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!activeHousehold) return;
  setFeedback('pin-feedback', '');
  try {
    const pin = el('input-parent-pin').value.replace(/\D/g, '').slice(0, 4);
    const res = await api(`/api/households/${encodeURIComponent(activeHousehold.slug)}/pin`, {
      method: 'POST',
      body: JSON.stringify({ pin })
    });
    activeHousehold.parent_pin = res.parentPin;
    trackEvent('pin_updated');
    setFeedback('pin-feedback', `✓ Emergency PIN saved (${res.parentPin}) & pushed to online devices.`, 'success');
  } catch (err) {
    setFeedback('pin-feedback', err.message || 'Failed to save PIN', 'error');
  }
});

el('btn-sync-pin')?.addEventListener('click', async () => {
  if (!activeHousehold) return;
  const btn = el('btn-sync-pin');
  const orig = btn.textContent;
  setFeedback('pin-feedback', '');
  try {
    btn.disabled = true;
    btn.textContent = 'Syncing…';
    const res = await api(`/api/households/${encodeURIComponent(activeHousehold.slug)}/sync`, {
      method: 'POST'
    });
    trackEvent('devices_force_synced', {
      online_count: res.pushedOnlineCount,
      total_devices: res.totalDevices
    });
    setFeedback('pin-feedback', `✓ Synced to ${res.pushedOnlineCount}/${res.totalDevices} online device(s).`, 'success');
  } catch (err) {
    setFeedback('pin-feedback', err.message || 'Sync failed', 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
});

let activeAppRulesTvId = null;
let appRulesState = { blocked: new Set(), limits: {}, knownApps: [] };

function renderAppRulesList() {
  const listEl = el('app-rules-list');
  if (!listEl) return;
  const byPkg = new Map();
  for (const app of appRulesState.knownApps) {
    byPkg.set(app.packageName, app.appName || app.packageName);
  }
  for (const pkg of appRulesState.blocked) {
    if (!byPkg.has(pkg)) byPkg.set(pkg, pkg);
  }
  for (const pkg of Object.keys(appRulesState.limits)) {
    if (!byPkg.has(pkg)) byPkg.set(pkg, pkg);
  }
  if (byPkg.size === 0) {
    listEl.innerHTML = '<div class="muted" style="font-size:13px;padding:8px 0;">No apps detected yet. Enable Usage Access on the device or add a package name below.</div>';
    return;
  }
  listEl.innerHTML = Array.from(byPkg.entries()).map(([pkg, name]) => {
    const isBlocked = appRulesState.blocked.has(pkg);
    const limitVal = appRulesState.limits[pkg] || '';
    return `
      <div class="app-rule-row" data-rule-pkg="${escapeHtml(pkg)}">
        <div class="app-rule-meta">
          <div class="app-rule-name">${escapeHtml(name)}</div>
          <div class="app-rule-pkg">${escapeHtml(pkg)}</div>
        </div>
        <div class="app-rule-controls">
          <input type="number" class="app-rule-limit-input" min="1" max="720" placeholder="min/d" value="${escapeHtml(String(limitVal))}" ${isBlocked ? 'disabled' : ''} aria-label="Daily limit in minutes for ${escapeHtml(name)}" />
          <button type="button" class="app-rule-block-btn ${isBlocked ? 'is-blocked' : ''}" data-toggle-block-pkg="${escapeHtml(pkg)}">
            ${isBlocked ? 'Blocked' : 'Allowed'}
          </button>
        </div>
      </div>
    `;
  }).join('');
}

async function openAppRulesModal(tvId) {
  activeAppRulesTvId = tvId;
  const tv = tvs.find((t) => t.id === tvId);
  if (el('app-rules-title')) el('app-rules-title').textContent = `App Rules — ${tv?.name || 'Device'}`;
  setFeedback('app-rules-feedback', '');
  el('modal-app-rules')?.classList.remove('hidden');
  if (el('app-rules-list')) {
    el('app-rules-list').innerHTML = '<div class="muted" style="font-size:13px;padding:8px 0;">Loading apps…</div>';
  }
  const res = await api(`/api/tvs/${encodeURIComponent(tvId)}/app-rules`);
  appRulesState = {
    blocked: new Set(res.blockedApps || []),
    limits: { ...(res.appLimits || {}) },
    knownApps: res.knownApps || []
  };
  if (el('toggle-guard-settings')) el('toggle-guard-settings').checked = Boolean(res.guardSettingsApps);
  renderAppRulesList();
}

el('app-rules-list')?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-toggle-block-pkg]');
  if (!btn) return;
  const pkg = btn.dataset.toggleBlockPkg;
  if (appRulesState.blocked.has(pkg)) appRulesState.blocked.delete(pkg);
  else appRulesState.blocked.add(pkg);
  renderAppRulesList();
});

el('app-rules-list')?.addEventListener('input', (e) => {
  const input = e.target.closest('.app-rule-limit-input');
  const row = e.target.closest('[data-rule-pkg]');
  if (!input || !row) return;
  const pkg = row.dataset.rulePkg;
  const val = Number(input.value);
  if (Number.isFinite(val) && val > 0) appRulesState.limits[pkg] = Math.round(val);
  else delete appRulesState.limits[pkg];
});

el('btn-add-rule-pkg')?.addEventListener('click', () => {
  const input = el('input-add-rule-pkg');
  const pkg = String(input?.value || '').trim();
  if (!/^[a-zA-Z0-9._-]+$/.test(pkg)) {
    setFeedback('app-rules-feedback', 'Enter a valid Android package name (e.g. com.roblox.client)', 'error');
    return;
  }
  setFeedback('app-rules-feedback', '');
  if (!appRulesState.knownApps.some((a) => a.packageName === pkg)) {
    appRulesState.knownApps.unshift({ packageName: pkg, appName: pkg, secondsUsed: 0 });
  }
  appRulesState.blocked.add(pkg);
  if (input) input.value = '';
  renderAppRulesList();
});

el('form-app-rules')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!activeAppRulesTvId) return;
  setFeedback('app-rules-feedback', '');
  try {
    const res = await api(`/api/tvs/${encodeURIComponent(activeAppRulesTvId)}/control`, {
      method: 'POST',
      body: JSON.stringify({
        action: 'app_rules',
        blockedApps: Array.from(appRulesState.blocked),
        appLimits: appRulesState.limits,
        guardSettingsApps: Boolean(el('toggle-guard-settings')?.checked)
      })
    });
    const idx = tvs.findIndex((t) => t.id === activeAppRulesTvId);
    if (idx >= 0) tvs[idx] = res.tv;
    setFeedback('app-rules-feedback', '✓ App rules saved & synced!', 'success');
    setTimeout(() => {
      el('modal-app-rules')?.classList.add('hidden');
      setFeedback('app-rules-feedback', '');
    }, 450);
  } catch (err) {
    setFeedback('app-rules-feedback', err.message || 'Failed to save app rules', 'error');
  }
});

let activeScheduleTvId = null;
let scheduleWheelBuilt = false;
let scheduleWheelScrollTimer = null;
let ignoreWheelScrollUntil = 0;

function formatResetHour(hour) {
  const h = ((Number(hour) % 24) + 24) % 24;
  const suffix = h < 12 ? 'AM' : 'PM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(h12).padStart(2, '0')}:00 ${suffix}`;
}

function closeResetHourWheel() {
  clearTimeout(scheduleWheelScrollTimer);
  el('schedule-reset-wheel-wrap')?.classList.add('hidden');
  el('btn-schedule-reset-trigger')?.setAttribute('aria-expanded', 'false');
}

function buildResetHourWheel() {
  const wheel = el('schedule-reset-wheel');
  if (!wheel || scheduleWheelBuilt) return;
  scheduleWheelBuilt = true;
  wheel.innerHTML = Array.from({ length: 24 }, (_, h) => `
    <button type="button" class="ios-wheel-item" role="option" data-reset-hour="${h}" aria-selected="false">
      ${formatResetHour(h)}
    </button>
  `).join('');

  wheel.addEventListener('click', (e) => {
    const item = e.target.closest('[data-reset-hour]');
    if (!item) return;
    setResetHour(Number(item.dataset.resetHour), 'smooth');
    setTimeout(closeResetHourWheel, 180);
  });

  wheel.addEventListener('scroll', () => {
    if (Date.now() < ignoreWheelScrollUntil) return;
    if (el('schedule-reset-wheel-wrap')?.classList.contains('hidden')) return;
    clearTimeout(scheduleWheelScrollTimer);
    scheduleWheelScrollTimer = setTimeout(() => {
      if (Date.now() < ignoreWheelScrollUntil) return;
      if (el('schedule-reset-wheel-wrap')?.classList.contains('hidden')) return;
      const hour = Math.max(0, Math.min(23, Math.round(wheel.scrollTop / 44)));
      applyResetHourSelection(hour);
    }, 60);
  }, { passive: true });
}

function applyResetHourSelection(hour) {
  const h = Math.max(0, Math.min(23, Math.round(Number(hour) || 0)));
  if (el('input-schedule-reset-hour')) el('input-schedule-reset-hour').value = String(h);
  if (el('schedule-reset-pill')) el('schedule-reset-pill').textContent = formatResetHour(h);
  el('schedule-reset-wheel')?.querySelectorAll('.ios-wheel-item').forEach((item) => {
    const selected = Number(item.dataset.resetHour) === h;
    item.classList.toggle('is-selected', selected);
    item.setAttribute('aria-selected', selected ? 'true' : 'false');
  });
}

function setResetHour(hour, behavior = 'auto') {
  buildResetHourWheel();
  const h = Math.max(0, Math.min(23, Math.round(Number(hour) || 0)));
  applyResetHourSelection(h);
  const wheel = el('schedule-reset-wheel');
  if (wheel) {
    ignoreWheelScrollUntil = Date.now() + (behavior === 'smooth' ? 400 : 100);
    clearTimeout(scheduleWheelScrollTimer);
    wheel.scrollTo({ top: h * 44, behavior });
  }
}

el('btn-schedule-reset-trigger')?.addEventListener('click', () => {
  const wrap = el('schedule-reset-wheel-wrap');
  const btn = el('btn-schedule-reset-trigger');
  if (!wrap || !btn) return;
  const opening = wrap.classList.contains('hidden');
  wrap.classList.toggle('hidden', !opening);
  btn.setAttribute('aria-expanded', opening ? 'true' : 'false');
  if (opening) {
    const currentHour = Number(el('input-schedule-reset-hour')?.value ?? 6);
    setResetHour(currentHour, 'auto');
  }
});

function formatHourLabel(hour) {
  const h = Number(hour) % 24;
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(h12).padStart(2, '0')}:00 ${suffix}`;
}

function populateBedtimeHourSelects() {
  const startSel = el('select-bedtime-start');
  const endSel = el('select-bedtime-end');
  if (!startSel || !endSel || startSel.options.length > 0) return;
  for (let h = 0; h < 24; h++) {
    const label = formatHourLabel(h);
    startSel.add(new Option(label, String(h)));
    endSel.add(new Option(label, String(h)));
  }
}

function syncScheduleToggleUI() {
  const enabled = Boolean(el('toggle-schedule-enabled')?.checked);
  const weekendEnabled = enabled && Boolean(el('toggle-weekend-limit')?.checked);
  const bedtimeEnabled = Boolean(el('toggle-bedtime-enabled')?.checked);
  const mins = Number(el('input-schedule-minutes')?.value || 60);
  const weekendMins = Number(el('input-weekend-minutes')?.value || 90);
  const startHour = Number(el('select-bedtime-start')?.value ?? 21);
  const endHour = Number(el('select-bedtime-end')?.value ?? 6);
  const statusEl = el('schedule-toggle-status');
  const fieldsEl = el('schedule-fields');
  const minsInput = el('input-schedule-minutes');
  const weekendWrap = el('weekend-limit-wrap');
  const weekendInput = el('input-weekend-minutes');
  const bedtimeStatusEl = el('bedtime-toggle-status');
  const bedtimeFieldsEl = el('bedtime-fields');
  const submitBtn = el('btn-save-schedule');

  if (statusEl) {
    statusEl.textContent = enabled
      ? (weekendEnabled ? `Active · ${mins}m weekday / ${weekendMins}m weekend` : `Active · ${mins} min/day`)
      : 'Off · Manual timers only';
  }
  fieldsEl?.classList.toggle('is-disabled', !enabled);
  if (minsInput) minsInput.disabled = !enabled;
  if (el('toggle-weekend-limit')) el('toggle-weekend-limit').disabled = !enabled;
  weekendWrap?.classList.toggle('hidden', !weekendEnabled);
  if (weekendInput) weekendInput.disabled = !weekendEnabled;

  if (!enabled) {
    el('schedule-reset-wheel-wrap')?.classList.add('hidden');
    el('btn-schedule-reset-trigger')?.setAttribute('aria-expanded', 'false');
  }

  if (bedtimeStatusEl) {
    bedtimeStatusEl.textContent = bedtimeEnabled
      ? `Active · Locks ${formatHourLabel(startHour)} – ${formatHourLabel(endHour)}`
      : 'Off · No automatic bedtime lock';
  }
  bedtimeFieldsEl?.classList.toggle('hidden', !bedtimeEnabled);

  if (submitBtn) {
    submitBtn.textContent = (enabled || bedtimeEnabled) ? 'Save Daily Schedule' : 'Turn Off Daily Schedule';
  }
  document.querySelectorAll('[data-schedule-preset]').forEach((chip) => {
    chip.classList.toggle('is-active', enabled && Number(chip.dataset.schedulePreset) === mins);
  });
}

el('toggle-schedule-enabled')?.addEventListener('change', syncScheduleToggleUI);
el('toggle-weekend-limit')?.addEventListener('change', syncScheduleToggleUI);
el('input-weekend-minutes')?.addEventListener('input', syncScheduleToggleUI);
el('toggle-bedtime-enabled')?.addEventListener('change', syncScheduleToggleUI);
el('select-bedtime-start')?.addEventListener('change', syncScheduleToggleUI);
el('select-bedtime-end')?.addEventListener('change', syncScheduleToggleUI);
el('input-schedule-minutes')?.addEventListener('input', syncScheduleToggleUI);

document.querySelectorAll('[data-schedule-step]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const input = el('input-schedule-minutes');
    if (!input) return;
    const step = Number(btn.dataset.scheduleStep || 0);
    const next = Math.max(1, Math.min(720, (Number(input.value) || 60) + step));
    input.value = String(next);
    syncScheduleToggleUI();
  });
});

document.querySelectorAll('[data-schedule-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const input = el('input-schedule-minutes');
    if (!input) return;
    input.value = String(Number(btn.dataset.schedulePreset || 60));
    syncScheduleToggleUI();
  });
});

function openScheduleModal(tvId) {
  activeScheduleTvId = tvId;
  populateBedtimeHourSelects();
  const tv = tvs.find((t) => t.id === tvId);
  const isEnabled = Boolean(tv?.dailyLimitMinutes && Number(tv.dailyLimitMinutes) > 0);
  const hasWeekend = Boolean(tv?.weekendLimitMinutes && Number(tv.weekendLimitMinutes) > 0);
  const bedtimeEnabled = Boolean(tv?.bedtimeEnabled);
  el('schedule-modal-title').textContent = `Daily Schedule — ${tv?.name || 'Device'}`;
  if (el('toggle-schedule-enabled')) el('toggle-schedule-enabled').checked = isEnabled;
  el('input-schedule-minutes').value = tv?.dailyLimitMinutes || 60;
  if (el('toggle-weekend-limit')) el('toggle-weekend-limit').checked = hasWeekend;
  if (el('input-weekend-minutes')) el('input-weekend-minutes').value = tv?.weekendLimitMinutes || 90;
  if (el('toggle-bedtime-enabled')) el('toggle-bedtime-enabled').checked = bedtimeEnabled;
  if (el('select-bedtime-start')) el('select-bedtime-start').value = String(tv?.bedtimeStartHour ?? 21);
  if (el('select-bedtime-end')) el('select-bedtime-end').value = String(tv?.bedtimeEndHour ?? 6);
  el('schedule-reset-wheel-wrap')?.classList.add('hidden');
  el('btn-schedule-reset-trigger')?.setAttribute('aria-expanded', 'false');
  setResetHour(tv?.dailyResetHour ?? 6, 'auto');
  setFeedback('schedule-feedback', '');
  syncScheduleToggleUI();
  el('modal-schedule').classList.remove('hidden');
}

el('form-schedule')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!activeScheduleTvId) return;
  setFeedback('schedule-feedback', '');
  const enabled = Boolean(el('toggle-schedule-enabled')?.checked);
  const weekendEnabled = enabled && Boolean(el('toggle-weekend-limit')?.checked);
  const bedtimeEnabled = Boolean(el('toggle-bedtime-enabled')?.checked);
  const bedtimeStartHour = Number(el('select-bedtime-start')?.value ?? 21);
  const bedtimeEndHour = Number(el('select-bedtime-end')?.value ?? 6);
  const tzOffsetMinutes = -new Date().getTimezoneOffset();
  try {
    const dailyLimitMinutes = enabled ? Number(el('input-schedule-minutes').value || 60) : null;
    const weekendLimitMinutes = weekendEnabled ? Number(el('input-weekend-minutes').value || 90) : null;
    const resetHour = Number(el('input-schedule-reset-hour').value ?? 6);
    const res = await api(`/api/tvs/${encodeURIComponent(activeScheduleTvId)}/control`, {
      method: 'POST',
      body: JSON.stringify({
        action: 'schedule',
        dailyLimitMinutes,
        weekendLimitMinutes,
        resetHour,
        tzOffsetMinutes,
        bedtimeEnabled,
        bedtimeStartHour,
        bedtimeEndHour
      })
    });
    const idx = tvs.findIndex((t) => t.id === activeScheduleTvId);
    if (idx >= 0) tvs[idx] = res.tv;
    trackEvent('tv_control_action', {
      control_action: enabled || bedtimeEnabled ? 'schedule_saved' : 'schedule_disabled',
      minutes: dailyLimitMinutes || 0
    });
    setFeedback(
      'schedule-feedback',
      enabled || bedtimeEnabled ? '✓ Schedule saved!' : '✓ Schedule turned off.',
      'success'
    );
    await new Promise((r) => setTimeout(r, 400));
    el('modal-schedule').classList.add('hidden');
    setFeedback('schedule-feedback', '');
    renderTvs();
  } catch (err) {
    setFeedback('schedule-feedback', err.message || 'Failed to update schedule', 'error');
  }
});

let pendingPlanSelection = null;

function isLifetimeHousehold() {
  const plan = activeHousehold?.plan;
  return plan === 'lifetime' || plan === 'pro';
}

function updatePlanFeatureLocks() {
  const locked = !isLifetimeHousehold();
  const addDeviceLocked = locked && tvs.length >= 1;
  el('add-tv-lock-icon')?.classList.toggle('hidden', !addDeviceLocked);
  el('share-partner-lock-icon')?.classList.toggle('hidden', !locked);
  el('invite-submit-lock-icon')?.classList.toggle('hidden', !locked);

  document.querySelectorAll('#modal-device-actions [data-sheet-action]').forEach((row) => {
    const action = row.dataset.sheetAction;
    if (action === 'screenshot' || action === 'usage' || action === 'app-rules' || action === 'logs') {
      row.classList.toggle('is-locked', locked);
      row.querySelector('[data-lifetime-lock]')?.classList.toggle('hidden', !locked);
    }
  });
}

function updatePlanBadge(plan) {
  const label = el('upgrade-plan-label');
  if (label) {
    if (plan === 'lifetime') label.textContent = 'Family Lifetime (Active)';
    else if (plan === 'pro') label.textContent = 'Pro Plan (Active)';
    else label.textContent = 'Upgrade to Lifetime';
  }
  updatePlanFeatureLocks();
}

const PLAN_PRICES = {
  lifetime: 'Rp 199.000 once'
};

function openCheckoutModal(planKey = 'lifetime', reason = '') {
  const select = el('checkout-plan-select');
  if (select && PLAN_PRICES[planKey]) select.value = planKey;
  el('checkout-total-amount').textContent = PLAN_PRICES[select?.value || 'lifetime'];
  const reasonBanner = el('checkout-reason-banner');
  if (reasonBanner) {
    if (reason) {
      reasonBanner.textContent = `🔒 ${reason}`;
      reasonBanner.classList.remove('hidden');
    } else {
      reasonBanner.textContent = '';
      reasonBanner.classList.add('hidden');
    }
  }
  el('checkout-success-box')?.classList.add('hidden');
  el('modal-checkout').classList.remove('hidden');
  trackEvent('begin_checkout', {
    currency: 'IDR',
    value: 199000,
    items: [{ item_id: planKey, item_name: 'Family Lifetime' }]
  });
}

document.querySelectorAll('[data-select-plan]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const planKey = btn.dataset.selectPlan || 'lifetime';
    trackEvent('select_item', { item_list_name: 'pricing', items: [{ item_id: planKey }] });
    if (!currentUser) {
      pendingPlanSelection = planKey;
      signInWithGoogle('pricing_plan');
      return;
    }
    openCheckoutModal(planKey);
  });
});

el('btn-upgrade-plan')?.addEventListener('click', () => {
  el('modal-account')?.classList.add('hidden');
  openCheckoutModal('lifetime');
});

el('checkout-plan-select')?.addEventListener('change', (e) => {
  el('checkout-total-amount').textContent = PLAN_PRICES[e.target.value] || 'Rp 199.000 once';
});

el('form-checkout')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!activeHousehold) return;
  const btn = el('btn-confirm-checkout');
  const successBox = el('checkout-success-box');
  const orig = btn.textContent;
  try {
    btn.disabled = true;
    btn.textContent = 'Connecting to Payment Gateway (Demo)...';
    successBox.classList.add('hidden');
    setFeedback('checkout-feedback', '');
    await new Promise((r) => setTimeout(r, 700));

    const res = await api('/api/billing/checkout', {
      method: 'POST',
      body: JSON.stringify({
        householdSlug: activeHousehold.slug,
        planKey: el('checkout-plan-select').value,
        paymentMethod: el('checkout-method-select').value
      })
    });
    activeHousehold.plan = res.plan;
    updatePlanBadge(res.plan);
    setAnalyticsUser(currentUser, activeHousehold);
    trackEvent('purchase', {
      transaction_id: res.orderId,
      currency: 'IDR',
      value: res.amountIdr || 199000,
      payment_type: el('checkout-method-select').value,
      items: [{ item_id: res.plan, item_name: 'Family Lifetime' }]
    });
    successBox.textContent = `✅ Demo payment successful! Order ${res.orderId} activated ${res.plan.toUpperCase()} on ${activeHousehold.name}.`;
    successBox.classList.remove('hidden');
  } catch (err) {
    setFeedback('checkout-feedback', err.message || 'Checkout failed', 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
});

getRedirectResult(auth).catch(() => {});

onAuthStateChanged(auth, async (user) => {
  currentUser = user;
  const queryPlan = new URLSearchParams(window.location.search).get('plan');
  if (queryPlan && !pendingPlanSelection) {
    pendingPlanSelection = queryPlan;
  }

  if (!user) {
    idToken = null;
    if (ws) ws.close();
    el('user-area').classList.add('hidden');
    await handleInviteIfPresent();
    showView('view-signin');
    return;
  }

  try {
    idToken = await user.getIdToken();
    await loadBootstrap();
    if (pendingPlanSelection && activeHousehold) {
      const plan = pendingPlanSelection;
      pendingPlanSelection = null;
      openCheckoutModal(plan);
    }
  } catch (err) {
    console.error('[auth] Bootstrap error:', err);
    toast(err.message || 'Failed to load dashboard', 4500);
    showView('view-signin');
  }
});
