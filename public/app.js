/* S Domino's Ordering — Flagship Storefront, Profile Bulk Orders & Ops Console (ZERO MOCK DATA) */
(() => {
  'use strict';

  const state = {
    user: null,
    token: localStorage.getItem('sdo_token') || '',
    store: null,
    menu: null,
    source: 'disconnected',
    lastQuery: '',
    lastResolvePayload: null,
    selectedCategory: 'All',
    vegOnly: false,
    priceFilter: 'all', // all | discounted | regular
    sortBy: 'default', // default | price_asc | price_desc | discount_desc
    searchQuery: '',
    cart: [],
    bulkDraftLegs: null,
    customItem: null,
    custSizeIdx: 0,
    custCrustIdx: 0,
    custToppings: new Set(),
    custComboPicks: {},
    editingCartIndex: null,
    ordersPollTimer: null,
    ordersPollCountdown: 15,
    activeThreadId: null,
    adminActiveThreadId: null,
    mcpTools: [],
    mcpCatFilter: 'All',
    mcpSearch: '',
    addresses: [],
    selectedCheckoutAddrId: '',
    lastGeo: null,
    sse: null,
    walletBalance: 0,
    upiId: '',
    upiName: '',
    lastSettings: null,
    proxyEnabled: false,
    proxyConfigured: false
  };

  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const inr = (n) =>
    `₹${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
  const inr2 = (n) =>
    `₹${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const fmtTime = (iso) =>
    iso
      ? new Date(iso).toLocaleString('en-IN', {
          day: '2-digit',
          month: 'short',
          hour: '2-digit',
          minute: '2-digit'
        })
      : '—';
  const toValidCoordClient = (v, min, max) => {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) return null;
    return n;
  };
  const hasValidCoordsClient = (lat, lng) => {
    const la = toValidCoordClient(lat, -90, 90);
    const ln = toValidCoordClient(lng, -180, 180);
    if (la === null || ln === null) return false;
    return !(Math.abs(la) < 0.0001 && Math.abs(ln) < 0.0001);
  };
  let cartHydrated = false;
  let checkoutValidateTimer = null;
  const cartLineKey = (it) => {
    const tops = (Array.isArray(it?.toppings) ? it.toppings : [])
      .map((t) => `${String(t.skuId)}:${Number(t.quantity || 1)}`)
      .sort()
      .join(',');
    const chs = (Array.isArray(it?.childItems) ? it.childItems : [])
      .map((c) => `${String(c.groupId)}=${String(c.skuId)}:${Number(c.quantity || 1)}`)
      .sort()
      .join(',');
    return [
      String(it?.skuId || ''),
      String(it?.variantSkuId || it?.skuId || ''),
      String(it?.sizeId || ''),
      String(it?.crust || ''),
      tops,
      chs
    ].join('|');
  };
  function saveCartToStorage() {
    if (!cartHydrated) return;
    try {
      localStorage.setItem(
        'sdo_cart_v1',
        JSON.stringify({
          storeKey: state.store?.storeId || state.store?.cacheKey || '',
          items: state.cart,
          savedAt: new Date().toISOString()
        })
      );
    } catch {
      // ignore storage quota errors
    }
  }
  function loadCartFromStorage() {
    try {
      const raw = JSON.parse(localStorage.getItem('sdo_cart_v1') || 'null');
      if (raw && Array.isArray(raw.items)) {
        state.cart = raw.items
          .filter((it) => it && it.skuId && Number(it.quantity || 0) > 0)
          .slice(0, 30)
          .map((it) => ({
            ...it,
            quantity: Math.max(1, Math.min(20, Math.round(Number(it.quantity || 1)))),
            toppings: Array.isArray(it.toppings) ? it.toppings : [],
            childItems: Array.isArray(it.childItems) ? it.childItems : []
          }));
      }
    } catch {
      // ignore corrupt cart storage
    } finally {
      cartHydrated = true;
    }
  }

  function toast(msg, kind = 'info') {
    const stack = $('toastStack');
    if (!stack) return;
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = msg;
    const dismiss = () => {
      if (el.dataset.closing) return;
      el.dataset.closing = '1';
      el.classList.add('toast-out');
      setTimeout(() => el.remove(), 220);
    };
    el.addEventListener('click', dismiss);
    stack.appendChild(el);
    setTimeout(dismiss, 3800);
  }

  function setBtnBusy(btn, label) {
    if (!btn) return;
    if (!btn.dataset.origHtml) btn.dataset.origHtml = btn.innerHTML;
    btn.disabled = true;
    btn.classList.add('is-loading');
    btn.innerHTML = `<span class="btn-spinner" aria-hidden="true"></span><span>${esc(label)}</span>`;
  }
  function clearBtnBusy(btn) {
    if (!btn) return;
    btn.disabled = false;
    btn.classList.remove('is-loading');
    if (btn.dataset.origHtml) {
      btn.innerHTML = btn.dataset.origHtml;
      delete btn.dataset.origHtml;
    }
  }
  function bumpEl(el, cls = 'is-bump') {
    if (!el) return;
    el.classList.remove(cls);
    void el.offsetWidth;
    el.classList.add(cls);
  }
  function applyHealthBadge(activeSessions, proxyEnabled) {
    const isAdmin = Boolean(state.user?.isAdmin);
    const hasLive = Number(activeSessions || 0) > 0;
    const led = $('syncLed');
    const chip = $('syncChip');
    if (hasLive) {
      if (led) led.className = 'status-led';
      if (chip) {
        chip.className = 'sync-chip';
        chip.textContent = proxyEnabled ? `Ready · Proxy (${activeSessions})` : `Ready · Live (${activeSessions})`;
        bumpEl(chip);
      }
      setConnBadge('READY', true);
    } else {
      if (led) led.className = 'status-led warn';
      if (chip) {
        chip.className = 'sync-chip warn';
        chip.textContent = isAdmin ? 'Add OTP Session' : 'Sync Paused';
        bumpEl(chip);
      }
      setConnBadge(isAdmin ? 'ADD OTP' : 'OFFLINE', false);
    }
    bumpEl($('globalConnBadge'));
  }

  async function api(url, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    if (opts.body && !(opts.body instanceof FormData) && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(url, {
      ...opts,
      headers,
      body:
        opts.body && !(opts.body instanceof FormData) && typeof opts.body !== 'string'
          ? JSON.stringify(opts.body)
          : opts.body
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function openModal(id) {
    $(id)?.classList.remove('hidden');
  }
  function closeModal(id) {
    $(id)?.classList.add('hidden');
    if (id === 'customizeModal') state.editingCartIndex = null;
  }

  function statusBadge(s) {
    const up = String(s || '').toUpperCase();
    const isLivePulse = [
      'ACTIVE',
      'PROCESSING',
      'OUT_FOR_DELIVERY',
      'PREPARING',
      'SESSION_ASSIGNED',
      'BUILDING_CART',
      'PLACING_ORDER',
      'APPLYING_PROMO',
      'APPLYING_GIFT_CARD',
      'RESOLVING_STORE'
    ].includes(up);
    const liveCls = isLivePulse ? ' b-live' : '';
    if (['DELIVERED', 'APPROVED', 'ACTIVE', 'AVAILABLE', 'ORDER_PLACED', 'CONFIRMED', 'HEALTHY', 'ANSWERED', 'RESOLVED', 'LIVE_MCP'].includes(up)) {
      return `<span class="badge b-green${liveCls}">${esc(s)}</span>`;
    }
    if (['CANCELLED', 'FAILED', 'REJECTED', 'DEPLETED', 'EXPIRED', 'LOGGED_OUT', 'ERROR', 'DEGRADED'].includes(up)) {
      return `<span class="badge b-red">${esc(s)}</span>`;
    }
    if (
      [
        'OUT_FOR_DELIVERY',
        'PREPARING',
        'PROCESSING',
        'QUEUED',
        'SESSION_ASSIGNED',
        'RESOLVING_STORE',
        'BUILDING_CART',
        'APPLYING_PROMO',
        'APPLYING_GIFT_CARD',
        'PLACING_ORDER',
        'OPEN',
        'PAYMENT_CONFIRMED'
      ].includes(up)
    ) {
      return `<span class="badge b-blue${liveCls}">${esc(s)}</span>`;
    }
    return `<span class="badge b-amber">${esc(s || 'PENDING')}</span>`;
  }

  function stepProgressBar(status) {
    const stages = [
      'PAYMENT_CONFIRMED',
      'SESSION_ASSIGNED',
      'BUILDING_CART',
      'ORDER_PLACED',
      'PREPARING',
      'OUT_FOR_DELIVERY',
      'DELIVERED'
    ];
    const idxMap = {
      PENDING_PAYMENT: -1,
      PAYMENT_CONFIRMED: 0,
      QUEUED: 0,
      SESSION_ASSIGNED: 1,
      RESOLVING_STORE: 1,
      APPLYING_PROMO: 2,
      BUILDING_CART: 2,
      APPLYING_GIFT_CARD: 2,
      PLACING_ORDER: 2,
      ORDER_PLACED: 3,
      PREPARING: 4,
      OUT_FOR_DELIVERY: 5,
      DELIVERED: 6
    };
    const isErr = ['FAILED', 'CANCELLED', 'AWAITING_OTP_OR_ADMIN'].includes(status);
    const activeIdx = idxMap[status] ?? 0;
    return `<div class="step-bar">${stages
      .map(
        (_, i) =>
          `<span class="step-seg ${
            isErr && i === Math.max(0, activeIdx)
              ? 'err'
              : i < activeIdx
              ? 'done'
              : i === activeIdx
              ? 'active'
              : ''
          }"></span>`
      )
      .join('')}</div>`;
  }

  // ---------- Navigation ----------
  function switchView(name) {
    if (name === 'admin' && !state.user?.isAdmin) {
      openModal('authModal');
      return toast('Sign in with the admin Google account to open Ops Console.', 'info');
    }
    document.querySelectorAll('.nav-pill').forEach((t) => t.classList.toggle('active', t.dataset.view === name));
    document.querySelectorAll('.mob-btn').forEach((t) => t.classList.toggle('active', t.dataset.view === name));
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    const target = $(`view${name[0].toUpperCase()}${name.slice(1)}`);
    if (target) target.classList.add('active');
    window.scrollTo({ top: 0, behavior: 'instant' });

    if (name === 'wallet') loadWallet();
    if (name === 'orders') loadUserOrders();
    if (name === 'profile') loadProfile();
    if (name === 'support') loadSupportThreads(false);
    if (name === 'admin') loadAdminAll();
    updateCartBadge();
  }

  function switchAdminTab(tabKey) {
    document.querySelectorAll('.aside-btn').forEach((b) => b.classList.toggle('active', b.dataset.atab === tabKey));
    document.querySelectorAll('.atab-pane').forEach((p) => p.classList.remove('active'));
    const pane = $(`atab${tabKey[0].toUpperCase()}${tabKey.slice(1)}`);
    if (pane) pane.classList.add('active');
    if (!state.user?.isAdmin) return;
    if (tabKey === 'health' || tabKey === 'overview') {
      loadAdminOverview();
      loadAdminHealthCheck();
    } else if (tabKey === 'accounts' || tabKey === 'sessions') {
      loadAdminAccounts();
    } else if (tabKey === 'orders') {
      loadAdminOrders();
    } else if (tabKey === 'connections') {
      loadAdminConnections();
      loadAdminMenuAudit();
    } else if (tabKey === 'menu') {
      loadAdminMenuAudit();
    } else if (tabKey === 'promos') {
      loadAdminPromos();
    } else if (tabKey === 'giftcards') {
      loadAdminGiftCards();
    } else if (tabKey === 'wallets') {
      loadAdminWallets();
    } else if (tabKey === 'support') {
      loadSupportThreads(true);
    }
  }

  // ---------- Auth & SSE ----------
  async function loadSession() {
    try {
      const data = await api('/api/auth/session');
      state.user = data.user || null;
      renderAuthUI();
      if (state.user) connectSSE();
    } catch {
      state.user = null;
      renderAuthUI();
    }
  }

  function renderAuthUI() {
    const isAdmin = Boolean(state.user?.isAdmin);
    if (state.user) {
      const first = String(state.user.name || 'User').split(' ')[0];
      const shortFirst = first.length > 10 ? `${first.slice(0, 9)}…` : first;
      $('authBtn').textContent = `${shortFirst} · Out`;
      state.walletBalance = Number(state.user.walletBalance || 0);
      $('profileAvatar').textContent = (first[0] || 'S').toUpperCase();
      $('profileDisplayName').textContent = state.user.name || 'Your Account';
      $('profileEmailLabel').textContent = `Signed in as ${state.user.email}`;
    } else {
      $('authBtn').textContent = 'Sign in';
      state.walletBalance = 0;
      $('profileAvatar').textContent = 'S';
      $('profileDisplayName').textContent = 'Your Account';
      $('profileEmailLabel').textContent = 'Sign in with Google to save details.';
    }
    document.querySelectorAll('.nav-admin, .mob-admin').forEach((el) => el.classList.toggle('hidden', !isAdmin));
    $('liveStateAdminBtn')?.classList.toggle('hidden', !isAdmin);
    $('quickProxyOptInBox')?.classList.toggle('hidden', !isAdmin);
    $('checkoutWalletLabel').textContent = `Balance: ${inr2(state.walletBalance)}`;
    if (isAdmin) refreshEgressPill();
  }

  async function refreshEgressPill(force = false) {
    if (!state.user?.isAdmin) return;
    try {
      const r = await api(`/api/admin/egress-info${force ? '?refresh=1' : ''}`);
      const e = r.egress || {};
      const label = `${e.viaProxy ? 'Proxy' : 'Direct'} · ${e.country || '?'}${e.ip ? ` (${e.ip})` : ''}`;
      if ($('quickEgressPill')) {
        $('quickEgressPill').className = e.country === 'IN' ? 'pill-tag cobalt' : 'pill-tag';
        $('quickEgressPill').textContent = `Exit: ${label}`;
      }
      if ($('otpProxyStatusPill')) {
        $('otpProxyStatusPill').className = e.country === 'IN' ? 'pill-tag cobalt' : 'pill-tag';
        $('otpProxyStatusPill').textContent = `Exit: ${label}`;
      }
    } catch {
      if ($('quickEgressPill')) $('quickEgressPill').textContent = 'Exit IP unavailable';
    }
  }

  async function doGoogleLogin(email, name) {
    try {
      const data = await api('/api/auth/google-login', { method: 'POST', body: { email, name } });
      state.token = data.token;
      state.user = data.user;
      localStorage.setItem('sdo_token', data.token);
      renderAuthUI();
      closeModal('authModal');
      connectSSE();
      toast(`Welcome, ${data.user.name}!`, 'success');
      if (data.user.isAdmin) loadAdminAll();
      loadWallet();
      loadUserOrders();
      loadProfile();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function connectSSE() {
    if (state.sse) state.sse.close();
    if (!state.token) return;
    const es = new EventSource(`/api/stream?token=${encodeURIComponent(state.token)}`);
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (
          [
            'order_update',
            'leg_update',
            'batch_started',
            'batch_queued',
            'batch_finished',
            'batch_paused',
            'tracking_update',
            'order_created',
            'payment_proof_submitted'
          ].includes(msg.type)
        ) {
          if ($('viewOrders').classList.contains('active')) loadUserOrders();
          if ($('viewAdmin').classList.contains('active') && state.user?.isAdmin) {
            loadAdminOrders();
            loadAdminOverview();
          }
        }
        if (['wallet_request', 'wallet_decision'].includes(msg.type)) {
          if ($('viewWallet').classList.contains('active')) loadWallet();
          if ($('viewAdmin').classList.contains('active') && state.user?.isAdmin) {
            loadAdminWallets();
            loadAdminOverview();
          }
        }
        if (msg.type === 'health_updated') {
          applyHealthBadge(msg.activeSessions, msg.proxyEnabled);
          if (msg.activeSessions === 0 && state.store && !state.store.deliverable) {
            renderStoreAndMenu();
          }
        }
        if (msg.type === 'sessions_updated' && state.user?.isAdmin) {
          loadAdminAccounts(msg.accountId ? { id: msg.accountId, kind: msg.action === 'expired' || msg.action === 'refresh_failed' ? 'err' : 'ok' } : null);
          loadAdminOverview();
          loadAdminHealthCheck();
        }
        if (msg.type === 'promos_updated' && state.user?.isAdmin) {
          loadAdminPromos();
          loadAdminOverview();
        }
        if (msg.type === 'gift_cards_updated' && state.user?.isAdmin) {
          loadAdminGiftCards();
          loadAdminOverview();
          if ($('atabOrders')?.classList.contains('active')) loadAdminOrders();
        }
        if (msg.type === 'settings_updated' && state.user?.isAdmin) {
          loadAdminConnections();
          loadAdminOverview();
        }
        if (msg.type === 'support_message') {
          if ($('viewSupport').classList.contains('active')) loadSupportThreads(false);
          if ($('viewAdmin').classList.contains('active') && state.user?.isAdmin) loadSupportThreads(true);
        }
      } catch {
        // ignore keepalive
      }
    };
    state.sse = es;
  }

  // ---------- Live India Geocoder Autocomplete ----------
  const autoTimers = new Map();
  function attachAutocomplete(inputId, menuId, onPick) {
    const inp = $(inputId);
    const menu = $(menuId);
    if (!inp || !menu) return;
    inp.addEventListener('input', () => {
      clearTimeout(autoTimers.get(inputId));
      const q = inp.value.trim();
      if (q.length < 3) {
        menu.classList.add('hidden');
        menu.innerHTML = '';
        return;
      }
      if (/^\d+$/.test(q) && q.length < 6) {
        menu.innerHTML = `<div class="auto-opt"><strong>Keep typing pincode (${q.length}/6 digits)</strong><span>Enter all 6 digits for exact India Post &amp; map lookup</span></div>`;
        menu.classList.remove('hidden');
        return;
      }
      if (/^\d+$/.test(q) && q.length > 6) {
        menu.innerHTML = `<div class="auto-opt"><strong>Indian pincodes are 6 digits</strong><span>Remove extra digits or type a landmark/locality name</span></div>`;
        menu.classList.remove('hidden');
        return;
      }
      menu.innerHTML = '<div class="auto-opt"><strong>Looking up real location…</strong><span>Checking India Post &amp; OpenStreetMap coordinates</span></div>';
      menu.classList.remove('hidden');
      autoTimers.set(
        inputId,
        setTimeout(async () => {
          try {
            const data = await api(`/api/location/search?q=${encodeURIComponent(q)}`);
            const places = data.places || [];
            if (!places.length) {
              menu.innerHTML =
                '<div class="auto-opt"><strong>No matching location found</strong><span>Try a valid 6-digit Indian pincode, landmark, or use GPS</span></div>';
              menu.classList.remove('hidden');
              return;
            }
            menu.innerHTML = places
              .map((p, i) => {
                const hasCoords = hasValidCoordsClient(p.lat, p.lng);
                const prec = p.coordPrecision === 'exact_pincode' ? ' · exact pin' : p.coordPrecision === 'district_approx' ? ' · approx' : '';
                const coordText = hasCoords
                  ? `${Number(p.lat).toFixed(5)}, ${Number(p.lng).toFixed(5)}${prec}`
                  : p.city || 'India Post';
                return `<button type="button" class="auto-opt" data-pidx="${i}">
                  <strong>${esc(p.name)}</strong>
                  <span>${esc(p.displayName)}</span>
                  <span class="auto-coords">${esc(coordText)}${p.pincode && !String(p.name || '').includes(p.pincode) ? ` · ${esc(p.pincode)}` : ''}</span>
                </button>`;
              })
              .join('');
            menu.classList.remove('hidden');
            menu.querySelectorAll('[data-pidx]').forEach((b) =>
              b.addEventListener('click', () => {
                const p = places[Number(b.dataset.pidx)];
                menu.classList.add('hidden');
                inp.value = p.name;
                onPick(p);
              })
            );
          } catch (err) {
            menu.innerHTML = `<div class="auto-opt"><strong>Lookup unavailable</strong><span>${esc(err.message || 'Try again or use GPS')}</span></div>`;
            menu.classList.remove('hidden');
          }
        }, /^\d{6}$/.test(q) ? 120 : 300)
      );
    });
    document.addEventListener('click', (e) => {
      if (!inp.contains(e.target) && !menu.contains(e.target)) menu.classList.add('hidden');
    });
  }

  function showSkeletonMenu() {
    $('liveConnectState').classList.add('hidden');
    $('unserviceableBox').classList.add('hidden');
    $('menuFilterBar').classList.add('hidden');
    $('menuGrid').innerHTML = Array.from({ length: 4 }, () => '<div class="skel-card"></div>').join('');
  }

  function showGeoReadout(geo) {
    const el = $('heroGeoReadout');
    if (!geo) {
      el?.classList.add('hidden');
      $('modalLocCoords')?.classList.add('hidden');
      return;
    }
    const hasCoords = hasValidCoordsClient(geo.lat, geo.lng);
    const coordStr = hasCoords ? `${Number(geo.lat).toFixed(5)}, ${Number(geo.lng).toFixed(5)}` : '';
    const title = geo.name || geo.suburb || geo.city || 'Current location detected';
    const sub = geo.displayName || [geo.city, geo.state, geo.pincode].filter(Boolean).join(', ') || 'Live GPS coordinates captured';

    if (el) {
      el.textContent = coordStr ? `GPS: ${coordStr}` : `Location: ${title}`;
      el.classList.remove('hidden');
    }
    const card = $('gpsLocatorCard');
    if (card) {
      card.classList.remove('locating');
      card.classList.add('ready');
    }
    if ($('gpsStatusTitle')) $('gpsStatusTitle').textContent = title;
    if ($('gpsStatusSub')) $('gpsStatusSub').textContent = sub;
    if ($('useGpsBtnLabel')) $('useGpsBtnLabel').textContent = 'Re-detect Location';
    if ($('gpsErrorTip')) $('gpsErrorTip').classList.add('hidden');
    if ($('modalLocStatus')) $('modalLocStatus').textContent = title;
    if ($('modalLocSub')) $('modalLocSub').textContent = sub;
    if ($('modalLocCoords')) {
      $('modalLocCoords').textContent = coordStr ? `GPS: ${coordStr}` : title;
      $('modalLocCoords').classList.remove('hidden');
    }
    state.lastGeo = geo;
    if (geo.suburb && !$('addrLandmark').value) $('addrLandmark').value = geo.suburb;
  }

  function setConnBadge(text, live = false) {
    const badge = $('globalConnBadge');
    badge.classList.remove('hidden', 'live', 'warn');
    badge.classList.add(live ? 'live' : 'warn');
    badge.textContent = text;
  }

  function renderLiveConnectionError(msg, geo, code, debug = null) {
    $('menuGrid').innerHTML = '';
    $('menuFilterBar').classList.add('hidden');
    $('unserviceableBox').classList.add('hidden');
    $('syncStatsPill')?.classList.add('hidden');
    $('syncRefreshBtn')?.classList.add('hidden');
    $('liveConnectState').classList.remove('hidden');

    const isAdmin = Boolean(state.user?.isAdmin);
    const isCf = code === 'CLOUDFRONT_BLOCKED' || String(msg || '').includes('403');
    const isCartId = code === 'CART_ID_REQUIRED';
    const isToolErr = code === 'TOOL_ERROR' || isCartId || /cartid.*required|missing|required/i.test(String(msg || ''));
    const isSessionErr = code === 'SESSION_REQUIRED' || code === 'SESSION_EXPIRED';

    $('syncLed').className = isCf ? 'status-led err' : 'status-led warn';
    $('syncChip').className = 'sync-chip warn';
    $('syncChip').textContent = isCf
      ? (isAdmin ? '403 · Add Proxy' : 'Unavailable')
      : isSessionErr
      ? (isAdmin ? 'Add Session' : 'Sync Paused')
      : isCartId
      ? (isAdmin ? 'cartId Needed' : 'Sync Issue')
      : isToolErr
      ? (isAdmin ? 'Check Schema' : 'Sync Issue')
      : 'Offline';
    $('syncStoreTitle').textContent = geo
      ? `Location detected (${geo.city || geo.name})`
      : "Live Domino's connection pending";
    $('syncStoreDetail').textContent = !isAdmin && (isCf || isSessionErr || isToolErr)
      ? 'Live store lookup hit a temporary issue. Tap Retry Live Check in a moment.'
      : msg;

    $('liveStateBadge').textContent = isCf
      ? (isAdmin ? 'CLOUDFRONT HTTP 403' : 'CONNECTION ISSUE')
      : isSessionErr
      ? (isAdmin ? 'SESSION REQUIRED' : 'STORE SYNC PAUSED')
      : isCartId
      ? (isAdmin ? 'CART ID REQUIRED' : 'STORE SYNC ISSUE')
      : isToolErr
      ? (isAdmin ? 'STORE LOOKUP ERROR' : 'STORE SYNC ISSUE')
      : 'CONNECTION REQUIRED';
    $('liveStateTitle').textContent = isSessionErr
      ? (isAdmin ? "Domino's Session Required" : 'Live Store Menu Is Temporarily Unavailable')
      : isCartId
      ? (isAdmin ? "Domino's Required a cartId for Store Lookup" : 'Could Not Load Your Nearby Store Right Now')
      : isCf
      ? (isAdmin ? "Domino's CloudFront Blocked Direct Request (HTTP 403)" : 'Live Store Connection Is Temporarily Unavailable')
      : isToolErr
      ? (isAdmin ? "Domino's Store Check Returned an Error" : 'Store Check Hit a Temporary Error')
      : "Could Not Reach Live Domino's Store";
    $('liveStateMsg').textContent = !isAdmin && (isCf || isSessionErr || isToolErr)
      ? 'Your GPS coordinates were detected accurately, but our live store sync could not complete right now. Please tap Retry Live Check in a moment.'
      : msg;

    if (geo) {
      const hasCoords = Number.isFinite(Number(geo.lat)) && Number.isFinite(Number(geo.lng)) && geo.lat !== null && geo.lng !== null;
      const coordLabel = hasCoords ? ` · (${Number(geo.lat).toFixed(5)}, ${Number(geo.lng).toFixed(5)})` : '';
      const cleanArea = [geo.name || geo.suburb, geo.city && geo.city !== geo.name ? geo.city : '', geo.state].filter(Boolean).join(', ') || geo.city || geo.name || 'Location detected';
      $('liveStateGeoChip').textContent = isAdmin ? `${geo.displayName || geo.name}${coordLabel}` : cleanArea;
      $('liveStateGeoChip').classList.remove('hidden');
      showGeoReadout(geo);
      $('headerStoreName').textContent = geo.name || geo.city || 'Location Resolved';
      $('headerStoreMeta').textContent = isCf
        ? (isAdmin ? 'CloudFront 403 · Add proxy or run in India' : 'Store sync temporarily unavailable')
        : isToolErr || isSessionErr
        ? (isAdmin ? 'Store check returned error' : 'Tap to retry live store check')
        : 'Store lookup pending';
    } else {
      $('liveStateGeoChip').classList.add('hidden');
    }

    $('liveStateStepsWrap')?.classList.toggle('hidden', !isAdmin);
    $('liveStateAdminBtn').classList.toggle('hidden', !isAdmin);
    $('quickProxyOptInBox')?.classList.toggle('hidden', !isAdmin || ((isToolErr || isSessionErr) && !isCf));
    const dbgWrap = $('liveStateDebugWrap');
    const dbgBox = $('liveStateDebugBox');
    if (dbgWrap && dbgBox) {
      if (isAdmin && debug && (debug.argsSent || debug.toolSchemaInfo || debug.rawData || (debug.cartProbeLog || []).length || (debug.toolNames || []).length)) {
        dbgBox.textContent = JSON.stringify({ error: msg, code, ...debug }, null, 2);
        dbgWrap.classList.remove('hidden');
      } else {
        dbgWrap.classList.add('hidden');
      }
    }
    if (isAdmin) refreshEgressPill();
    $('openCartBtn').disabled = true;
    setConnBadge(isCf ? '403 · PROXY' : isCartId ? 'CART ID' : isToolErr ? 'STORE ERR' : isSessionErr ? 'SYNC PAUSED' : 'OFFLINE', false);
  }

  function saveLastLocation(payload, geo) {
    if (geo && typeof geo === 'object') state.lastGeo = geo;
    try {
      const candLat = geo?.lat ?? payload?.lat ?? null;
      const candLng = geo?.lng ?? payload?.lng ?? null;
      const valid = hasValidCoordsClient(candLat, candLng);
      const label = geo?.name || geo?.city || payload?.searchQuery || '';
      localStorage.setItem(
        'sdo_last_loc',
        JSON.stringify({
          payload: valid
            ? { lat: Number(candLat), lng: Number(candLng), ...(payload?.searchQuery ? { searchQuery: payload.searchQuery } : {}) }
            : payload?.searchQuery
            ? { searchQuery: payload.searchQuery }
            : null,
          label,
          pincode: geo?.pincode || '',
          lat: valid ? Number(candLat) : null,
          lng: valid ? Number(candLng) : null,
          savedAt: new Date().toISOString()
        })
      );
    } catch {
      // ignore storage quota errors
    }
  }

  function reconcileCartWithLiveMenu(menu) {
    if (!state.cart.length || !menu || menu.menuError) return;
    const liveItems = menu.items || [];
    if (!liveItems.length) return;
    const bySku = new Map(liveItems.map((i) => [String(i.skuId), i]));
    let removedCount = 0;
    let updatedCount = 0;
    const nextCart = [];

    for (const c of state.cart) {
      const live = bySku.get(String(c.skuId));
      if (!live) {
        removedCount += 1;
        continue;
      }
      const sizes = live.sizes || [];
      const matchSize = sizes.find((s) => String(s.sizeId) === String(c.sizeId)) || sizes[0];
      const crustPool = Array.isArray(matchSize?.crusts) && matchSize.crusts.length ? matchSize.crusts : live.crusts || [];
      const matchCrust = crustPool.find((cr) => getCrustName(cr) === c.crust);
      const allowedTop = new Map((live.toppings || []).map((t) => [String(t.skuId), t]));
      const nextToppings = (Array.isArray(c.toppings) ? c.toppings : [])
        .map((t) => {
          const lt = allowedTop.get(String(t.skuId));
          return lt ? { skuId: String(lt.skuId), name: lt.name, price: Number(lt.price || 0), quantity: Number(t.quantity || 1) } : null;
        })
        .filter(Boolean);
      const toppingsExtra = nextToppings.reduce((s, t) => s + Number(t.price || 0) * Number(t.quantity || 1), 0);
      const comboExtra = (Array.isArray(c.childItems) ? c.childItems : []).reduce((s, ch) => s + Number(ch.price || 0) * Number(ch.quantity || 1), 0);
      const baseSell = Number(matchSize?.price ?? live.basePrice ?? c.unitPrice);
      const baseMrp = Math.max(baseSell, Number(matchSize?.mrp ?? live.baseMrp ?? baseSell));
      const extras = getCrustPrice(matchCrust) + toppingsExtra + comboExtra;
      const nextPrice = baseSell + extras;
      const nextMrp = baseMrp + extras;
      if (Math.abs(nextPrice - Number(c.unitPrice || 0)) > 0.001) {
        updatedCount += 1;
      }
      nextCart.push({
        ...c,
        variantSkuId: (typeof matchCrust === 'object' && matchCrust?.skuId) || matchSize?.skuId || live.skuId,
        name: live.name || c.name,
        image: live.image || c.image,
        sizeId: (typeof matchCrust === 'object' && matchCrust?.sizeId) || (matchSize ? matchSize.sizeId : c.sizeId),
        sizeName: matchSize?.name || c.sizeName,
        toppings: nextToppings,
        unitPrice: nextPrice,
        unitMrp: nextMrp
      });
    }

    if (removedCount || updatedCount) {
      state.cart = nextCart;
      updateCartBadge();
      const parts = [];
      if (updatedCount) parts.push(`${updatedCount} item price${updatedCount > 1 ? 's' : ''} updated`);
      if (removedCount) parts.push(`${removedCount} unavailable item${removedCount > 1 ? 's' : ''} removed`);
      toast(`Live store sync: ${parts.join(', ')}.`, removedCount ? 'error' : 'info');
    } else {
      state.cart = nextCart;
      saveCartToStorage();
    }
  }

  async function resolveLocation(payload, forceRefresh = false) {
    if (payload?.searchQuery) state.lastQuery = payload.searchQuery;
    state.lastResolvePayload = payload;
    showSkeletonMenu();
    try {
      $('headerStoreMeta').textContent = "Resolving real coordinates & Domino's store...";
      const data = await api('/api/location/resolve', {
        method: 'POST',
        body: { ...payload, forceRefresh }
      });
      state.store = data.store;
      state.menu = data.menu;
      state.source = data.source;
      saveLastLocation(payload, data.geo);
      if (data.geo) showGeoReadout(data.geo);
      if (data.store?.deliverable && data.menu) reconcileCartWithLiveMenu(data.menu);
      renderStoreAndMenu();
      populateProfileBulkSelector();
      const liveCount = (data.menu?.items || []).length;
      const mErr = data.menu?.menuError || '';
      if (!forceRefresh) {
        if (!data.store?.deliverable) {
          toast("Domino's doesn't deliver to this location yet.", 'error');
        } else if (mErr && !liveCount) {
          toast(`Store ${data.store.storeId || ''} connected, but menu sync hit an error.`.trim(), 'error');
        } else {
          toast(`Live store connected: ${data.store.name}`, 'success');
        }
      } else if (data.store?.deliverable) {
        if (mErr && !liveCount) {
          toast(state.user?.isAdmin ? mErr : 'Could not refresh live menu right now. Try again shortly.', 'error');
        } else if (!liveCount) {
          toast('No live items returned for this store yet. Try again in a moment.', 'error');
        } else {
          const changes = (data.menu?.priceChanges || []).length;
          toast(
            changes
              ? `Prices refreshed — ${changes} live price change${changes > 1 ? 's' : ''} detected.`
              : `Live menu & prices synced (${liveCount} items).`,
            'success'
          );
        }
      }
    } catch (err) {
      const geo = err.data?.geo || null;
      const code = err.data?.code || (String(err.message).includes('403') ? 'CLOUDFRONT_BLOCKED' : 'OFFLINE');
      saveLastLocation(payload, geo);
      renderLiveConnectionError(err.message, geo, code, err.data?.debug || null);
      if (!forceRefresh) {
        const isAdmin = Boolean(state.user?.isAdmin);
        const toastMsg = !isAdmin && ['SESSION_REQUIRED', 'CART_ID_REQUIRED', 'TOOL_ERROR', 'CLOUDFRONT_BLOCKED'].includes(code)
          ? 'Could not load your nearby store right now. Please tap Retry Live Check.'
          : err.message;
        toast(toastMsg, 'error');
      }
    }
  }

  function setGpsLocating(isLocating, statusTitle = 'Detecting your current location…', statusSub = 'Hold tight while your device reads live GPS coordinates.') {
    const card = $('gpsLocatorCard');
    const btn = $('useGpsBtn');
    const label = $('useGpsBtnLabel');
    if (card) {
      card.classList.toggle('locating', isLocating);
      if (isLocating) card.classList.remove('ready');
    }
    if (btn) btn.disabled = isLocating;
    if (label) label.textContent = isLocating ? 'Detecting GPS…' : state.lastResolvePayload ? 'Re-detect Location' : 'Detect My Current Location';
    if (isLocating) {
      if ($('gpsStatusTitle')) $('gpsStatusTitle').textContent = statusTitle;
      if ($('gpsStatusSub')) $('gpsStatusSub').textContent = statusSub;
      $('gpsErrorTip')?.classList.add('hidden');
    }
  }

  function showGpsError(msg) {
    const tip = $('gpsErrorTip');
    if (tip) {
      tip.textContent = msg;
      tip.classList.remove('hidden');
    }
    if ($('gpsStatusTitle')) $('gpsStatusTitle').textContent = 'Location access needed';
    if ($('gpsStatusSub')) $('gpsStatusSub').textContent = 'Enable Location permission and tap Detect again.';
    toast(msg, 'error');
  }

  function requestGpsLocation() {
    if (!navigator.geolocation) {
      return showGpsError('Your browser does not support GPS location. Try entering your 6-digit pincode or landmark above.');
    }
    setGpsLocating(true);
    const onPos = async (pos) => {
      try {
        if ($('gpsStatusTitle')) $('gpsStatusTitle').textContent = 'Checking nearest Domino\'s store…';
        await resolveLocation({ lat: pos.coords.latitude, lng: pos.coords.longitude });
      } finally {
        setGpsLocating(false);
      }
    };
    const onFinalErr = (err) => {
      setGpsLocating(false);
      if (err?.code === 1) {
        showGpsError('Location permission was denied. Allow Location in browser site settings or enter your 6-digit pincode above.');
      } else if (err?.code === 3) {
        showGpsError('GPS timed out. Move near a window, or enter your 6-digit pincode / landmark above.');
      } else {
        showGpsError('Could not read GPS right now. Ensure Location/GPS is on, or enter your 6-digit pincode above.');
      }
    };
    navigator.geolocation.getCurrentPosition(
      onPos,
      (err) => {
        if (err?.code === 2 || err?.code === 3) {
          if ($('gpsStatusSub')) $('gpsStatusSub').textContent = 'High-accuracy GPS slow — trying network location…';
          navigator.geolocation.getCurrentPosition(
            onPos,
            onFinalErr,
            { enableHighAccuracy: false, timeout: 15000, maximumAge: 120000 }
          );
          return;
        }
        onFinalErr(err);
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 15000 }
    );
  }

  function getCrustName(c) {
    return typeof c === 'string' ? c : c?.name || 'Standard';
  }
  function getCrustPrice(c) {
    return typeof c === 'object' ? Number(c?.price || 0) : 0;
  }

  function changeSkuCartQty(skuId, delta) {
    const item = (state.menu?.items || []).find((i) => String(i.skuId) === String(skuId));
    if (delta < 0) {
      for (let i = state.cart.length - 1; i >= 0; i -= 1) {
        if (String(state.cart[i].skuId) === String(skuId)) {
          state.cart[i].quantity -= 1;
          if (state.cart[i].quantity <= 0) state.cart.splice(i, 1);
          break;
        }
      }
    } else if (delta > 0 && item) {
      const existing = state.cart.find((c) => String(c.skuId) === String(skuId));
      if (existing) {
        existing.quantity = Math.min(20, existing.quantity + 1);
      } else {
        if ((item.comboGroups || []).length) {
          openCustomizer(item.skuId);
          return;
        }
        const sz = (item.sizes || [])[0];
        const crustPool = Array.isArray(sz?.crusts) && sz.crusts.length ? sz.crusts : item.crusts || [];
        const cr = crustPool[0];
        const baseSell = Number(sz?.price ?? item.basePrice ?? 0);
        const baseMrp = Math.max(baseSell, Number(sz?.mrp ?? item.baseMrp ?? baseSell));
        const crExtra = getCrustPrice(cr);
        state.bulkDraftLegs = null;
        state.cart.push({
          skuId: item.skuId,
          variantSkuId: String((typeof cr === 'object' && cr?.skuId) || sz?.skuId || item.skuId),
          name: item.name,
          menuType: item.menuType || 'MAIN',
          sizeId: String((typeof cr === 'object' && cr?.sizeId) || sz?.sizeId || '2'),
          sizeName: sz?.name || 'Standard',
          crust: getCrustName(cr),
          crustPrice: crExtra,
          toppings: [],
          childItems: [],
          quantity: 1,
          unitPrice: Math.round((baseSell + crExtra) * 100) / 100,
          unitMrp: Math.round((baseMrp + crExtra) * 100) / 100,
          image: item.image
        });
      }
    }
    updateCartBadge();
    renderStoreAndMenu();
  }

  function renderStoreAndMenu() {
    const s = state.store;
    const m = state.menu;
    $('liveConnectState').classList.add('hidden');
    if (!s) {
      $('unserviceableBox').classList.add('hidden');
      $('menuFilterBar').classList.add('hidden');
      $('menuGrid').innerHTML = '';
      $('openCartBtn').disabled = state.cart.length === 0;
      return;
    }
    const deliverable = Boolean(s?.deliverable);

    setConnBadge(deliverable ? 'LIVE STORE' : 'NO DELIVERY', deliverable);
    $('syncLed').className = deliverable ? (m?.menuError && !(m?.items || []).length ? 'status-led warn' : 'status-led') : 'status-led err';
    $('syncChip').className = deliverable ? (m?.menuError && !(m?.items || []).length ? 'sync-chip warn' : 'sync-chip') : 'sync-chip warn';
    $('syncChip').textContent = deliverable ? (m?.menuError && !(m?.items || []).length ? 'Menu error' : 'Live auto-sync') : 'Unavailable';
    $('syncRefreshBtn')?.classList.toggle('hidden', !deliverable);

    const statsPill = $('syncStatsPill');
    if (statsPill) {
      const hiddenCount = (m?.removedUnavailable || []).length;
      const priceDeltas = (m?.priceChanges || []).length;
      const parts = [];
      if (hiddenCount) parts.push(`${hiddenCount} unavailable hidden`);
      if (priceDeltas) parts.push(`${priceDeltas} price update${priceDeltas > 1 ? 's' : ''}`);
      if (deliverable && parts.length) {
        statsPill.textContent = parts.join(' · ');
        statsPill.className = priceDeltas ? 'pill-tag cobalt' : 'pill-tag';
        statsPill.classList.remove('hidden');
      } else {
        statsPill.classList.add('hidden');
      }
    }

    $('openCartBtn').disabled = !deliverable && state.cart.length === 0;

    $('headerStoreName').textContent = s.name;
    $('headerStoreMeta').textContent = deliverable
      ? `${s.etaMinutes ? `${s.etaMinutes} min · ` : ''}${s.city || ''}`
      : 'Not deliverable here';
    $('syncStoreTitle').textContent = deliverable ? s.name : 'Delivery unavailable at this location';
    $('syncStoreDetail').textContent = deliverable
      ? m?.menuError && !(m?.items || []).length
        ? `Store connected, but live menu fetch returned an error: ${m.menuError}`
        : m?.menuWarning
        ? `Showing ${m?.items?.length || 0} available items · ${m.menuWarning}`
        : `Showing ${m?.items?.length || 0} live available items · Prices & stock sync automatically (${fmtTime(m?.syncedAt)})`
      : 'Domino\'s does not deliver to this GPS location yet.';
    $('heroEtaLabel').textContent = deliverable && s.etaMinutes ? `${s.etaMinutes} min ETA` : 'Live Store Sync';
    $('heroStoreBadge').textContent = deliverable ? (s.storeId ? `Store ${s.storeId}` : 'Live Store') : 'Unavailable';
    $('unserviceableQueryLabel').textContent = state.lastQuery || s.city || 'this area';
    $('unserviceableDetail').textContent = s.rawMessage
      ? `Domino's returned: ${s.rawMessage}`
      : 'Try moving to a nearby deliverable area and tap Re-detect Location.';

    $('unserviceableBox').classList.toggle('hidden', deliverable);
    $('menuFilterBar').classList.toggle('hidden', !deliverable || !(m?.items || []).length);
    if (!deliverable) {
      $('menuGrid').innerHTML = '';
      return;
    }

    const isAdmin = Boolean(state.user?.isAdmin);
    if (!(m?.items || []).length && m?.menuError) {
      $('menuGrid').innerHTML = `
        <div class="surface empty-card menu-grid-span">
          <span class="setup-badge">MENU SYNC ERROR</span>
          <h3>${esc(s.storeId ? `Store ${s.storeId}` : s.name || 'Your store')} is deliverable, but the live menu couldn't load</h3>
          <p class="muted">${esc(isAdmin ? m.menuError : 'We could not load live items for this store right now. Please tap Retry Menu Sync in a moment.')}</p>
          <div class="btn-row center-row mt-12">
            <button class="btn btn-primary" id="menuErrorRetryBtn" type="button">↻ Retry Menu Sync</button>
            ${isAdmin && m.menuDebug ? '<button class="btn btn-outline" id="menuCopyDebugBtn" type="button">Copy Debug JSON</button>' : ''}
          </div>
        </div>`;
      $('menuErrorRetryBtn')?.addEventListener('click', () => {
        if (state.lastResolvePayload) return resolveLocation(state.lastResolvePayload, true);
        if (hasValidCoordsClient(state.lastGeo?.lat, state.lastGeo?.lng)) {
          return resolveLocation({ lat: Number(state.lastGeo.lat), lng: Number(state.lastGeo.lng) }, true);
        }
        return requestGpsLocation();
      });
      $('menuCopyDebugBtn')?.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(JSON.stringify(m.menuDebug, null, 2));
          toast('Menu debug JSON copied.', 'success');
        } catch {
          toast('Could not copy automatically.', 'info');
        }
      });
      return;
    }

    const allItems = m?.items || [];
    const catCounts = new Map();
    const catSet = new Set();
    let discountedTotal = 0;
    for (const c of m?.categories || []) {
      const label = String(c || '').trim();
      if (label) catSet.add(label);
    }
    for (const it of allItems) {
      const label = String(it.category || 'Menu').trim() || 'Menu';
      catSet.add(label);
      catCounts.set(label, (catCounts.get(label) || 0) + 1);
      if (it.hasDiscount || Number(it.baseMrp || 0) > Number(it.basePrice || 0)) discountedTotal += 1;
    }
    const regularTotal = Math.max(0, allItems.length - discountedTotal);
    if ($('discountedChipCount')) $('discountedChipCount').textContent = String(discountedTotal);
    if ($('discountedOnlyBtn')) $('discountedOnlyBtn').classList.toggle('active', state.priceFilter === 'discounted');
    if ($('regularOnlyBtn')) $('regularOnlyBtn').classList.toggle('active', state.priceFilter === 'regular');
    if ($('menuSortSelect')) $('menuSortSelect').value = state.sortBy || 'default';

    const mergedCats = [...catSet].sort((a, b) => {
      if (a === 'Menu' && b !== 'Menu') return 1;
      if (b === 'Menu' && a !== 'Menu') return -1;
      return 0;
    });
    const cats = ['All', ...mergedCats];
    if (!cats.includes(state.selectedCategory)) state.selectedCategory = 'All';
    $('categoryPills').innerHTML = cats
      .map((c) => {
        const cnt = c === 'All' ? allItems.length : catCounts.get(c) || 0;
        return `<button class="toggle-chip ${state.selectedCategory === c ? 'active' : ''}" data-cat="${esc(c)}" type="button">${esc(c)} <span class="chip-count">${cnt}</span></button>`;
      })
      .join('');
    $('categoryPills')
      .querySelectorAll('button')
      .forEach((b) =>
        b.addEventListener('click', () => {
          state.selectedCategory = b.dataset.cat;
          renderStoreAndMenu();
        })
      );

    const q = String(state.searchQuery || '').trim().toLowerCase();
    const isItemDiscounted = (it) => Boolean(it.hasDiscount || Number(it.baseMrp || it.mrp || 0) > Number(it.basePrice || 0));
    const getItemDiscPct = (it) => {
      if (it.discountPercent > 0) return Number(it.discountPercent);
      const mrp = Number(it.baseMrp || it.mrp || 0);
      const sell = Number(it.basePrice || 0);
      return mrp > sell && sell > 0 ? Math.round(((mrp - sell) / mrp) * 100) : 0;
    };

    const items = allItems.filter((it) => {
      const itemCat = String(it.category || 'Menu').trim() || 'Menu';
      if (state.selectedCategory !== 'All' && itemCat !== state.selectedCategory) return false;
      if (state.vegOnly && !it.isVeg) return false;
      if (state.priceFilter === 'discounted' && !isItemDiscounted(it)) return false;
      if (state.priceFilter === 'regular' && isItemDiscounted(it)) return false;
      if (q && !`${it.name || ''} ${it.description || ''} ${itemCat}`.toLowerCase().includes(q)) return false;
      return true;
    });

    if (state.sortBy === 'price_asc') items.sort((a, b) => Number(a.basePrice || 0) - Number(b.basePrice || 0));
    else if (state.sortBy === 'price_desc') items.sort((a, b) => Number(b.basePrice || 0) - Number(a.basePrice || 0));
    else if (state.sortBy === 'discount_desc') items.sort((a, b) => getItemDiscPct(b) - getItemDiscPct(a) || Number(a.basePrice || 0) - Number(b.basePrice || 0));

    const metaEl = $('menuPriceMeta');
    if (metaEl) {
      if (allItems.length) {
        metaEl.classList.remove('hidden');
        const activeFilterTag = state.priceFilter === 'discounted' ? ' · Showing Offers only' : state.priceFilter === 'regular' ? ' · Showing Regular MRP only' : '';
        metaEl.innerHTML = `<span>Showing <strong>${items.length}</strong> of <strong>${allItems.length}</strong> live items${activeFilterTag}</span><span><strong>${discountedTotal}</strong> discounted · <strong>${regularTotal}</strong> regular MRP</span>`;
      } else {
        metaEl.classList.add('hidden');
      }
    }

    if (!items.length) {
      $('menuGrid').innerHTML = `<div class="surface menu-grid-span"><p class="muted">${
        allItems.length
          ? 'No items match your filter at this store. Try switching category or clearing Offers/Regular filter.'
          : 'This store returned zero available items right now. Try refreshing prices in a moment.'
      }</p></div>`;
      return;
    }

    const qtyBySku = new Map();
    for (const c of state.cart) {
      const k = String(c.skuId);
      qtyBySku.set(k, (qtyBySku.get(k) || 0) + Number(c.quantity || 0));
    }

    $('menuGrid').innerHTML = items
      .map((it) => {
        const itemName = String(it.name || it.skuId || 'Menu Item').trim();
        const itemCat = String(it.category || 'Menu').trim() || 'Menu';
        const sizeCount = (it.sizes || []).length;
        const hasCustom = sizeCount > 1 || (it.crusts || []).length > 1 || (it.toppings || []).length > 0 || (it.comboGroups || []).length > 0;
        const inCartQty = qtyBySku.get(String(it.skuId)) || 0;
        const disc = isItemDiscounted(it);
        const sellPrice = Number(it.basePrice || 0);
        const mrpPrice = Math.max(sellPrice, Number(it.baseMrp || it.mrp || sellPrice));
        const saveAmt = Math.max(0, Math.round((mrpPrice - sellPrice) * 100) / 100);
        const discPct = getItemDiscPct(it);
        const customHint = (it.comboGroups || []).length
          ? 'Combo choices'
          : (it.toppings || []).length
          ? 'Customizable'
          : sizeCount > 1
          ? `${sizeCount} sizes`
          : '';
        const priceHtml = disc
          ? `<div class="price-block">
               <div class="price-row"><span class="price">${inr(sellPrice)}</span><span class="mrp-strike">MRP ${inr(mrpPrice)}</span></div>
               ${saveAmt > 0 ? `<span class="save-pill">Save ${inr(saveAmt)}</span>` : ''}
             </div>`
          : `<div class="price-block">
               <span class="price">${inr(sellPrice)}</span>
               <span class="mrp-plain">MRP ${inr(sellPrice)}</span>
             </div>`;
        const actionHtml = inCartQty
          ? `<div class="mc-actions">
               ${hasCustom ? `<button class="btn btn-outline btn-sm" data-add-sku="${esc(it.skuId)}" type="button" title="Customize options">Options</button>` : ''}
               <div class="qty-stepper">
                 <button type="button" data-qty-dec="${esc(it.skuId)}" aria-label="Remove one">−</button>
                 <span>${inCartQty}</span>
                 <button type="button" data-qty-inc="${esc(it.skuId)}" aria-label="Add one">+</button>
               </div>
             </div>`
          : `<button class="btn btn-primary btn-sm" data-add-sku="${esc(it.skuId)}" type="button">${hasCustom ? 'Customize' : '+ Add'}</button>`;
        const isCutout = /beverage|drink|coke|cola|sprite|fanta|thums|water|coffee|juice|cake|dip/i.test(`${itemCat} ${itemName}`);
        const rawUrl = it.rawImageUrl && /^https?:\/\//i.test(String(it.rawImageUrl)) ? String(it.rawImageUrl) : '';
        const proxyFallback = rawUrl ? `/api/image-proxy?url=${encodeURIComponent(rawUrl)}` : '';
        const imgSrc = it.image || proxyFallback || '';
        const fbAttr = imgSrc && proxyFallback && imgSrc !== proxyFallback ? ` data-fb-src="${esc(proxyFallback)}"` : '';
        const imgHtml = imgSrc
          ? `<img class="mc-photo" src="${esc(imgSrc)}"${fbAttr} alt="${esc(itemName)}" loading="lazy" referrerpolicy="no-referrer" />
             <div class="mc-img-fallback" style="display:none"><img src="/images/logo.jpg" alt="" /><span>${esc(itemName)}</span></div>`
          : `<div class="mc-img-fallback"><img src="/images/logo.jpg" alt="" /><span>${esc(itemName)}</span></div>`;
        return `
      <article class="menu-card">
        <div class="mc-img mc-clickable${isCutout ? ' is-contain' : ''}" data-add-sku="${esc(it.skuId)}" role="button" tabindex="0" aria-label="Customize ${esc(itemName)}">
          ${imgHtml}
          <span class="veg-dot ${it.isVeg ? '' : 'nv'}" title="${it.isVeg ? 'Veg' : 'Non-Veg'}"></span>
          ${it.isBestseller ? '<span class="best-tag">Bestseller</span>' : ''}
          ${disc && discPct > 0 ? `<span class="discount-badge">${discPct}% OFF</span>` : ''}
          ${customHint ? `<span class="size-pill">${esc(customHint)}</span>` : ''}
        </div>
        <div class="mc-body">
          <span class="mc-cat-tag">${esc(itemCat)}</span>
          <h3 class="mc-clickable" data-add-sku="${esc(it.skuId)}">${esc(itemName)}</h3>
          <p>${esc(it.description || '')}</p>
          <div class="mc-foot">
            ${priceHtml}
            ${actionHtml}
          </div>
        </div>
      </article>`;
      })
      .join('');

    $('menuGrid')
      .querySelectorAll('img.mc-photo')
      .forEach((img) =>
        img.addEventListener('error', () => {
          const fb = img.dataset.fbSrc;
          if (fb && !img.dataset.fbTried) {
            img.dataset.fbTried = '1';
            img.src = fb;
            return;
          }
          img.style.display = 'none';
          if (img.nextElementSibling) img.nextElementSibling.style.display = 'grid';
        })
      );
    $('menuGrid')
      .querySelectorAll('[data-add-sku]')
      .forEach((btn) => {
        btn.addEventListener('click', () => openCustomizer(btn.dataset.addSku));
        if (btn.getAttribute('role') === 'button') {
          btn.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              openCustomizer(btn.dataset.addSku);
            }
          });
        }
      });
    $('menuGrid')
      .querySelectorAll('[data-qty-dec]')
      .forEach((btn) => btn.addEventListener('click', () => changeSkuCartQty(btn.dataset.qtyDec, -1)));
    $('menuGrid')
      .querySelectorAll('[data-qty-inc]')
      .forEach((btn) => btn.addEventListener('click', () => changeSkuCartQty(btn.dataset.qtyInc, 1)));
  }

  // ---------- Interactive Customizer & Cart ----------
  function getActiveCustomizerCrusts() {
    const item = state.customItem;
    if (!item) return [{ name: 'Standard', price: 0 }];
    const sz = (item.sizes || [])[state.custSizeIdx] || (item.sizes || [])[0];
    const pool = Array.isArray(sz?.crusts) && sz.crusts.length ? sz.crusts : item.crusts || [];
    return pool.length ? pool : [{ name: 'Standard', price: 0 }];
  }

  function renderCustomizerControls() {
    const item = state.customItem;
    if (!item) return;
    const sizes = item.sizes || [];
    if (state.custSizeIdx >= sizes.length) state.custSizeIdx = 0;

    // 1. Hidden selects kept in sync for compatibility
    $('custSizeSelect').innerHTML = sizes
      .map((s, idx) => `<option value="${esc(s.sizeId)}" data-price="${Number(s.price || 0)}" ${idx === state.custSizeIdx ? 'selected' : ''}>${esc(s.name)} — ${inr(s.price)}</option>`)
      .join('');

    // 2. Interactive Size Cards with real MRP & Discount
    $('custSizeGrid').innerHTML = sizes
      .map((s, idx) => {
        const sp = Number(s.price || 0);
        const smrp = Math.max(sp, Number(s.mrp || sp));
        const disc = smrp > sp;
        const pct = disc ? Math.round(((smrp - sp) / smrp) * 100) : 0;
        return `<button type="button" class="cust-opt-card ${idx === state.custSizeIdx ? 'active' : ''}" data-sz-idx="${idx}">
          <strong>${esc(s.name)}</strong>
          <div class="cust-opt-prices"><span>${inr(sp)}</span>${disc ? `<span class="mrp-strike">${inr(smrp)}</span>` : ''}</div>
          ${disc && pct > 0 ? `<span class="cust-opt-tag">${pct}% OFF</span>` : ''}
        </button>`;
      })
      .join('');
    $('custSizeGrid').querySelectorAll('[data-sz-idx]').forEach((b) =>
      b.addEventListener('click', () => {
        state.custSizeIdx = Number(b.dataset.szIdx);
        state.custCrustIdx = 0;
        renderCustomizerControls();
      })
    );

    // 3. Interactive Crust Chips (dynamic per selected size!)
    const crusts = getActiveCustomizerCrusts();
    if (state.custCrustIdx >= crusts.length) state.custCrustIdx = 0;
    $('custCrustSelect').innerHTML = crusts
      .map((c, idx) => {
        const nm = getCrustName(c);
        const ex = getCrustPrice(c);
        return `<option value="${esc(nm)}" data-extra="${ex}" ${idx === state.custCrustIdx ? 'selected' : ''}>${esc(nm)}</option>`;
      })
      .join('');
    if ($('custCrustSection')) $('custCrustSection').classList.toggle('hidden', crusts.length <= 1 && getCrustName(crusts[0]) === 'Standard');
    $('custCrustGrid').innerHTML = crusts
      .map((c, idx) => {
        const nm = getCrustName(c);
        const ex = getCrustPrice(c);
        return `<button type="button" class="cust-chip ${idx === state.custCrustIdx ? 'active' : ''}" data-cr-idx="${idx}">
          <span>${esc(nm)}</span>
          <small>${ex > 0 ? `+${inr(ex)}` : 'Included'}</small>
        </button>`;
      })
      .join('');
    $('custCrustGrid').querySelectorAll('[data-cr-idx]').forEach((b) =>
      b.addEventListener('click', () => {
        state.custCrustIdx = Number(b.dataset.crIdx);
        renderCustomizerControls();
      })
    );

    // 4. Optional Extra Toppings (only shown if Domino's live menu returns toppings[])
    const toppings = item.toppings || [];
    $('custToppingsWrap').classList.toggle('hidden', !toppings.length);
    if (toppings.length) {
      $('custToppingsGrid').innerHTML = toppings
        .map((t) => {
          const active = state.custToppings.has(String(t.skuId));
          return `<button type="button" class="cust-chip ${active ? 'active' : ''}" data-top-sku="${esc(t.skuId)}">
            <span class="veg-mini" style="${t.isVeg ? '' : 'border-color:#b91c1c;background:#fee2e2'}"></span>
            <span>${esc(t.name)}</span>
            <small>${Number(t.price || 0) > 0 ? `+${inr(t.price)}` : 'Free'}</small>
          </button>`;
        })
        .join('');
      $('custToppingsGrid').querySelectorAll('[data-top-sku]').forEach((b) =>
        b.addEventListener('click', () => {
          const sku = b.dataset.topSku;
          if (state.custToppings.has(sku)) state.custToppings.delete(sku);
          else state.custToppings.add(sku);
          renderCustomizerControls();
        })
      );
    }

    // 5. Optional Combo Group Choices (only shown if Domino's live menu returns comboGroups[])
    const groups = item.comboGroups || [];
    $('custComboWrap').classList.toggle('hidden', !groups.length);
    if (groups.length) {
      $('custComboGroups').innerHTML = groups
        .map((g) => {
          const picked = state.custComboPicks[g.groupId] || '';
          return `<div class="cust-combo-group">
            <div class="cust-combo-group-hd"><span>${esc(g.name)}</span><small class="muted">${g.minSelect > 0 ? 'Required' : 'Optional'}</small></div>
            <div class="cust-chip-grid">
              ${(g.options || [])
                .map(
                  (o) => `<button type="button" class="cust-chip ${picked === o.skuId ? 'active' : ''}" data-cg-id="${esc(g.groupId)}" data-cg-sku="${esc(o.skuId)}">
                    <span>${esc(o.name)}</span>
                    ${Number(o.price || 0) > 0 ? `<small>+${inr(o.price)}</small>` : ''}
                  </button>`
                )
                .join('')}
            </div>
          </div>`;
        })
        .join('');
      $('custComboGroups').querySelectorAll('[data-cg-sku]').forEach((b) =>
        b.addEventListener('click', () => {
          state.custComboPicks[b.dataset.cgId] = b.dataset.cgSku;
          renderCustomizerControls();
        })
      );
    }

    updateCustomizerPrice();
  }

  function openCustomizer(skuId, editIdx = null) {
    const item = (state.menu?.items || []).find((i) => String(i.skuId) === String(skuId));
    if (!item) return;
    state.customItem = item;
    state.editingCartIndex = editIdx !== null && state.cart[editIdx] ? editIdx : null;
    const existing = state.editingCartIndex !== null ? state.cart[state.editingCartIndex] : null;

    if (existing) {
      const szIdx = (item.sizes || []).findIndex((s) => String(s.sizeId) === String(existing.sizeId));
      state.custSizeIdx = szIdx >= 0 ? szIdx : 0;
      const crusts = getActiveCustomizerCrusts();
      const crIdx = crusts.findIndex((c) => getCrustName(c) === existing.crust);
      state.custCrustIdx = crIdx >= 0 ? crIdx : 0;
      state.custToppings = new Set((existing.toppings || []).map((t) => String(t.skuId)));
      state.custComboPicks = {};
      for (const ch of existing.childItems || []) state.custComboPicks[ch.groupId] = String(ch.skuId);
      for (const g of item.comboGroups || []) {
        if (!state.custComboPicks[g.groupId] && g.options?.[0]?.skuId) state.custComboPicks[g.groupId] = String(g.options[0].skuId);
      }
    } else {
      state.custSizeIdx = 0;
      state.custCrustIdx = 0;
      state.custToppings = new Set();
      state.custComboPicks = {};
      for (const g of item.comboGroups || []) {
        if (g.options?.[0]?.skuId) state.custComboPicks[g.groupId] = String(g.options[0].skuId);
      }
    }

    $('custItemName').textContent = item.name;
    if ($('custVegDot')) {
      $('custVegDot').className = `veg-dot inline ${item.isVeg ? '' : 'nv'}`;
      $('custVegDot').title = item.isVeg ? 'Veg' : 'Non-Veg';
    }
    const isCutout = /beverage|drink|coke|cola|sprite|fanta|thums|water|coffee|juice|cake|dip/i.test(`${item.category || ''} ${item.name || ''}`);
    $('custItemImg').className = `cust-photo${isCutout ? ' is-contain' : ''}`;
    $('custItemImg').src = item.image || '/images/logo.jpg';
    $('custItemImg').onerror = () => {
      $('custItemImg').onerror = null;
      $('custItemImg').src = '/images/logo.jpg';
    };
    $('custItemDesc').textContent = item.description || '';
    const initQty = existing ? Math.max(1, Math.min(20, Number(existing.quantity || 1))) : 1;
    $('custQtyInput').value = String(initQty);
    if ($('custQtyDisplay')) $('custQtyDisplay').textContent = String(initQty);
    renderCustomizerControls();
    openModal('customizeModal');
  }

  function computeCustomizerNumbers() {
    const item = state.customItem;
    if (!item) return null;
    const sz = (item.sizes || [])[state.custSizeIdx] || (item.sizes || [])[0];
    const crusts = getActiveCustomizerCrusts();
    const cr = crusts[state.custCrustIdx] || crusts[0];
    const qty = Math.max(1, Math.min(20, Number($('custQtyInput').value || 1)));
    const baseSell = Number(sz?.price ?? item.basePrice ?? 0);
    const baseMrp = Math.max(baseSell, Number(sz?.mrp ?? item.baseMrp ?? baseSell));
    const crustExtra = getCrustPrice(cr);
    const selectedToppings = (item.toppings || [])
      .filter((t) => state.custToppings.has(String(t.skuId)))
      .map((t) => ({ skuId: String(t.skuId), name: t.name, price: Number(t.price || 0), quantity: 1 }));
    const toppingsExtra = selectedToppings.reduce((s, t) => s + t.price, 0);
    const selectedChildren = [];
    let comboExtra = 0;
    for (const g of item.comboGroups || []) {
      const pickSku = state.custComboPicks[g.groupId];
      const opt = (g.options || []).find((o) => String(o.skuId) === String(pickSku));
      if (opt) {
        comboExtra += Number(opt.price || 0);
        selectedChildren.push({ groupId: String(g.groupId), skuId: String(opt.skuId), name: opt.name, quantity: 1, price: Number(opt.price || 0) });
      }
    }
    const unitPrice = Math.round((baseSell + crustExtra + toppingsExtra + comboExtra) * 100) / 100;
    const unitMrp = Math.round((baseMrp + crustExtra + toppingsExtra + comboExtra) * 100) / 100;
    const unitSave = Math.max(0, Math.round((unitMrp - unitPrice) * 100) / 100);
    const discPct = baseMrp > baseSell ? Math.round(((baseMrp - baseSell) / baseMrp) * 100) : 0;
    return { item, sz, cr, qty, baseSell, baseMrp, crustExtra, selectedToppings, toppingsExtra, selectedChildren, comboExtra, unitPrice, unitMrp, unitSave, discPct };
  }

  function updateCustomizerPrice() {
    const c = computeCustomizerNumbers();
    if (!c) return;
    const totalSell = Math.round(c.unitPrice * c.qty * 100) / 100;
    const totalMrp = Math.round(c.unitMrp * c.qty * 100) / 100;
    const totalSave = Math.max(0, Math.round((totalMrp - totalSell) * 100) / 100);

    $('custHeadPrice').textContent = inr(c.unitPrice);
    $('custHeadMrp').textContent = `MRP ${inr(c.unitMrp)}`;
    $('custHeadMrp').classList.toggle('hidden', c.unitSave <= 0);
    $('custHeadSave').textContent = `Save ${inr(c.unitSave)}`;
    $('custHeadSave').classList.toggle('hidden', c.unitSave <= 0);
    $('custDiscountBadge').textContent = `${c.discPct}% OFF`;
    $('custDiscountBadge').classList.toggle('hidden', c.discPct <= 0);

    $('custBdBase').textContent = inr(c.baseSell * c.qty);
    $('custBdMrpRow').classList.toggle('hidden', c.unitSave <= 0);
    $('custBdMrp').textContent = inr(c.baseMrp * c.qty);
    $('custBdCrustRow').classList.toggle('hidden', c.crustExtra <= 0);
    $('custBdCrust').textContent = `+${inr(c.crustExtra * c.qty)}`;
    $('custBdToppingsRow').classList.toggle('hidden', c.toppingsExtra <= 0);
    $('custBdToppings').textContent = `+${inr(c.toppingsExtra * c.qty)}`;
    $('custBdSaveRow').classList.toggle('hidden', totalSave <= 0);
    $('custBdSave').textContent = `-${inr(totalSave)}`;

    const ctaPrefix = state.editingCartIndex !== null ? 'Update Item' : 'Add to Cart';
    $('custAddBtn').innerHTML = `${ctaPrefix} · <span id="custComputedPrice">${inr(totalSell)}</span>`;
    if ($('custQtyDisplay')) {
      $('custQtyDisplay').textContent = String(c.qty);
      $('custQtyDisplay').classList.remove('qty-pop');
      void $('custQtyDisplay').offsetWidth;
      $('custQtyDisplay').classList.add('qty-pop');
    }
  }

  function addCustomizedItemToCart() {
    const c = computeCustomizerNumbers();
    if (!c) return;
    for (const g of c.item.comboGroups || []) {
      if (g.minSelect > 0 && !c.selectedChildren.some((ch) => ch.groupId === String(g.groupId))) {
        return toast(`Please select an option for "${g.name}".`, 'error');
      }
    }
    const variantSkuId = String((typeof c.cr === 'object' && c.cr?.skuId) || c.sz?.skuId || c.item.skuId);
    const lineObj = {
      skuId: c.item.skuId,
      variantSkuId,
      name: c.item.name,
      menuType: c.item.menuType || 'MAIN',
      sizeId: (typeof c.cr === 'object' && c.cr?.sizeId) || c.sz?.sizeId || '',
      sizeName: c.sz?.name || 'Standard',
      crust: getCrustName(c.cr),
      crustPrice: c.crustExtra,
      toppings: c.selectedToppings,
      childItems: c.selectedChildren,
      quantity: c.qty,
      unitPrice: c.unitPrice,
      unitMrp: c.unitMrp,
      image: c.item.image
    };
    state.bulkDraftLegs = null;
    const wasEditing = state.editingCartIndex !== null && state.cart[state.editingCartIndex];
    if (wasEditing) {
      state.cart[state.editingCartIndex] = lineObj;
      state.editingCartIndex = null;
    } else {
      const key = cartLineKey(lineObj);
      const match = state.cart.find((c) => cartLineKey(c) === key);
      if (match) {
        match.quantity = Math.min(20, Number(match.quantity || 1) + Number(lineObj.quantity || 1));
      } else {
        state.cart.push(lineObj);
      }
    }
    updateCartBadge(true);
    if (state.store?.deliverable) renderStoreAndMenu();
    closeModal('customizeModal');
    if (wasEditing && !$('checkoutModal')?.classList.contains('hidden')) {
      renderCheckoutModal();
      toast(`Updated ${c.item.name}`, 'success');
    } else {
      toast(`Added ${c.qty}× ${c.item.name} to cart`, 'success');
    }
  }

  function updateCartBadge(bump = false) {
    saveCartToStorage();
    const count = state.cart.reduce((s, i) => s + i.quantity, 0);
    const total = state.cart.reduce((s, i) => s + i.unitPrice * i.quantity, 0);
    $('cartCountLabel').textContent = String(count);
    $('openCartBtn').disabled = !state.store?.deliverable && count === 0;
    if (bump) {
      $('openCartBtn').classList.remove('badge-bump');
      void $('openCartBtn').offsetWidth;
      $('openCartBtn').classList.add('badge-bump');
    }
    const fc = $('floatingCartBar');
    if (fc) {
      const onAdmin = $('viewAdmin')?.classList.contains('active');
      fc.classList.toggle('hidden', count === 0 || Boolean(onAdmin));
      if ($('fcCount')) $('fcCount').textContent = `${count} item${count === 1 ? '' : 's'}`;
      if ($('fcTotal')) $('fcTotal').textContent = inr(total);
    }
  }

  // ---------- Profile, My Addresses Book & Shared Address Formatting/Validation ----------
  const cleanAddrText = (v, max = 140) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

  function normIndianPhone(raw) {
    let digits = String(raw ?? '').replace(/\D/g, '');
    if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
    else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
    return digits.slice(0, 10);
  }

  function normPincode(raw) {
    return String(raw ?? '').replace(/\D/g, '').slice(0, 6);
  }

  function formatIndianPhone(raw) {
    const d = normIndianPhone(raw);
    if (d.length !== 10) return raw ? String(raw) : '';
    return `+91 ${d.slice(0, 5)} ${d.slice(5)}`;
  }

  function getSilentGeoFields() {
    const g = state.lastGeo || null;
    const s = state.store || null;
    return {
      city: cleanAddrText(g?.city || s?.city || '', 80),
      pincode: normPincode(g?.pincode || s?.pincode || ''),
      street: cleanAddrText(g?.road || g?.suburb || '', 140),
      lat: g?.lat ?? s?.lat ?? null,
      lng: g?.lng ?? s?.lng ?? null
    };
  }

  function formatAddressLine(a = {}) {
    const head = [a.houseNo, a.floorTower].map((x) => cleanAddrText(x)).filter(Boolean).join(', ');
    const lm = cleanAddrText(a.landmark);
    const lmPart = lm ? (/^(near|opp|opposite|behind|next to|beside)\b/i.test(lm) ? lm : `Near ${lm}`) : '';
    return [head, lmPart].filter(Boolean).join(', ');
  }

  function setFieldError(inputId, msg = '') {
    const input = $(inputId);
    const errEl = document.querySelector(`[data-err-for="${inputId}"]`);
    if (errEl) errEl.textContent = msg || '';
    if (!input) return;
    const phoneGroup = input.closest('.phone-input-group');
    if (phoneGroup) phoneGroup.classList.toggle('input-invalid', Boolean(msg));
    input.classList.toggle('input-invalid', Boolean(msg));
  }

  function clearFieldErrors(ids = []) {
    ids.forEach((id) => setFieldError(id, ''));
  }

  function syncTypePills(pillsId, selectId, value = 'Home') {
    const safeVal = ['Home', 'Work', 'Other'].includes(value) ? value : 'Home';
    if ($(selectId)) $(selectId).value = safeVal;
    const container = $(pillsId);
    if (!container) return;
    container.querySelectorAll('.type-pill').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.typeVal === safeVal);
    });
  }

  function updateSomeoneElseUI(mode = 'profile') {
    const isProf = mode === 'profile';
    const checked = Boolean($(isProf ? 'profForSomeoneElse' : 'recSomeoneElse')?.checked);
    const box = $(isProf ? 'profReceiverBox' : 'checkoutReceiverBox');
    const badge = $(isProf ? 'profSomeoneElseBadge' : 'recSomeoneElseBadge');
    const nameInput = $(isProf ? 'profRecName' : 'recName');
    const phoneInput = $(isProf ? 'profRecPhone' : 'recPhone');
    if (box) box.classList.toggle('someone-else', checked);
    if (badge) badge.classList.toggle('hidden', !checked);
    if (nameInput) nameInput.placeholder = checked ? "Their full name *" : 'Full name';
    if (phoneInput) phoneInput.placeholder = checked ? "Their 10-digit mobile" : '9876543210';
    const nameLabel = $(isProf ? 'profRecNameLabel' : 'recNameLabel');
    const phoneLabel = $(isProf ? 'profRecPhoneLabel' : 'recPhoneLabel');
    if (nameLabel && nameLabel.firstChild?.nodeType === 3) {
      nameLabel.firstChild.textContent = checked ? "Receiver Name (Someone Else) " : 'Receiver Name ';
    }
    if (phoneLabel && phoneLabel.firstChild?.nodeType === 3) {
      phoneLabel.firstChild.textContent = checked ? "Receiver Mobile (Someone Else) " : 'Receiver Mobile ';
    }
  }

  function updateAddressPreview(mode = 'profile') {
    const isProf = mode === 'profile';
    const out = $(isProf ? 'profAddrPreviewText' : 'checkoutAddrPreviewText');
    if (!out) return;
    const formatted = formatAddressLine({
      houseNo: $(isProf ? 'profHouse' : 'addrHouse')?.value || '',
      landmark: $(isProf ? 'profLandmark' : 'addrLandmark')?.value || ''
    });
    const recName = cleanAddrText($(isProf ? 'profRecName' : 'recName')?.value || '');
    const recPhone = formatIndianPhone($(isProf ? 'profRecPhone' : 'recPhone')?.value || '');
    const someone = Boolean($(isProf ? 'profForSomeoneElse' : 'recSomeoneElse')?.checked);
    if (!formatted) {
      out.classList.add('muted');
      out.textContent = 'Enter house no and landmark to preview.';
      return;
    }
    out.classList.remove('muted');
    const recText = recName || recPhone ? ` · ${someone ? 'Deliver to' : 'Call'} ${[recName, recPhone].filter(Boolean).join(' ')}` : '';
    out.textContent = `${formatted}${recText}`;
  }

  function validateAddressFormFields(vals, ids, { requireReceiver = false } = {}) {
    clearFieldErrors(Object.values(ids).filter(Boolean));
    const errs = [];
    const addErr = (id, msg) => {
      if (id) setFieldError(id, msg);
      errs.push({ id, msg });
    };

    if (!vals.houseNo || vals.houseNo.length < 2) {
      addErr(ids.houseNo, 'Enter your Flat / House / Floor No (at least 2 characters).');
    }
    if (!vals.landmark || vals.landmark.length < 3) {
      addErr(ids.landmark, 'Enter a clear Landmark / Area (at least 3 characters).');
    }

    const mustHaveReceiver = requireReceiver || Boolean(vals.forSomeoneElse);
    if (mustHaveReceiver && (!vals.receiverName || vals.receiverName.length < 2)) {
      addErr(ids.receiverName, vals.forSomeoneElse ? "Enter the receiver's full name." : 'Receiver name is required (min 2 chars).');
    } else if (vals.receiverName && vals.receiverName.length < 2) {
      addErr(ids.receiverName, 'Receiver name must be at least 2 characters.');
    }

    const isValidMobile = (p) => /^[6-9]\d{9}$/.test(p) && !/^(\d)\1{9}$/.test(p);
    if (mustHaveReceiver && !isValidMobile(vals.receiverPhone)) {
      addErr(ids.receiverPhone, 'Enter a valid 10-digit Indian mobile (starts with 6–9, no repeated digits).');
    } else if (vals.receiverPhone && !isValidMobile(vals.receiverPhone)) {
      addErr(ids.receiverPhone, 'Must be a valid 10-digit Indian mobile (starts with 6–9, no repeated digits).');
    }

    if (errs.length) {
      const firstId = errs[0].id;
      if (firstId && $(firstId)) {
        $(firstId).focus({ preventScroll: false });
        $(firstId).scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      return { ok: false, firstError: errs[0].msg };
    }
    return { ok: true };
  }

  function resetAddressEditor() {
    if (!$('addressEditorForm')) return;
    $('addressEditorForm').reset();
    $('editAddrId').value = '';
    syncTypePills('profAddrTypePills', 'profAddrType', 'Home');
    clearFieldErrors(['profHouse', 'profLandmark', 'profRecName', 'profRecPhone']);
    $('addrEditorTitle').textContent = 'Add New Address';
    $('saveAddressBtn').textContent = 'Save Address';
    $('profAddrDefault').checked = (state.addresses || []).length === 0;
    updateSomeoneElseUI('profile');
    updateAddressPreview('profile');
    $('addressEditorForm').classList.add('hidden');
  }

  function openAddressEditor(addr = null) {
    if (!state.user) return openModal('authModal');
    const form = $('addressEditorForm');
    if (!form) return;
    if (addr) {
      clearFieldErrors(['profHouse', 'profLandmark', 'profRecName', 'profRecPhone']);
      $('editAddrId').value = addr.id || '';
      $('addrEditorTitle').textContent = `Edit ${addr.addressType || 'Address'}`;
      $('saveAddressBtn').textContent = 'Update Address';
      syncTypePills('profAddrTypePills', 'profAddrType', addr.addressType || 'Home');
      $('profHouse').value = addr.houseNo || '';
      $('profLandmark').value = addr.landmark || '';
      $('profForSomeoneElse').checked = Boolean(addr.forSomeoneElse);
      $('profRecName').value = addr.receiverName || '';
      $('profRecPhone').value = normIndianPhone(addr.receiverPhone || '');
      $('profAddrDefault').checked = Boolean(addr.isDefault);
      updateSomeoneElseUI('profile');
      updateAddressPreview('profile');
    } else {
      resetAddressEditor();
      $('profRecName').value = state.user?.name || '';
      $('profRecPhone').value = normIndianPhone($('profPhone')?.value || '');
      updateAddressPreview('profile');
    }
    form.classList.remove('hidden');
    form.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function applyAddressToCheckout(addr, markActive = true) {
    if (!addr) return;
    if (markActive) state.selectedCheckoutAddrId = addr.id || '';
    clearFieldErrors(['addrHouse', 'addrLandmark', 'recName', 'recPhone']);
    if ($('addrHouse')) $('addrHouse').value = addr.houseNo || '';
    if ($('addrLandmark')) $('addrLandmark').value = addr.landmark || '';
    syncTypePills('checkoutAddrTypePills', 'addrType', addr.addressType || 'Home');
    if ($('recSomeoneElse')) $('recSomeoneElse').checked = Boolean(addr.forSomeoneElse);
    if (addr.receiverName && $('recName')) $('recName').value = addr.receiverName;
    else if (state.user?.name && $('recName') && !$('recName').value) $('recName').value = state.user.name;
    if (addr.receiverPhone && $('recPhone')) $('recPhone').value = normIndianPhone(addr.receiverPhone);
    if ($('saveNewAddrCheck')) $('saveNewAddrCheck').checked = false;
    updateSomeoneElseUI('checkout');
    updateAddressPreview('checkout');
    renderCheckoutSavedAddresses();
  }

  function renderProfileAddresses() {
    const listEl = $('profileAddressesList');
    const countPill = $('addressCountPill');
    const addrs = state.addresses || [];
    if (countPill) countPill.textContent = `${addrs.length} saved`;
    if (!listEl) return;

    if (!state.user) {
      listEl.innerHTML = '<div class="addr-empty muted small">Sign in with Google to view and save your delivery addresses.</div>';
      return;
    }
    if (!addrs.length) {
      listEl.innerHTML = '<div class="addr-empty muted small">No saved addresses yet. Tap <strong>+ Add Address</strong> above to save one for quick checkout.</div>';
      return;
    }

    listEl.innerHTML = addrs
      .map((a) => {
        const formatted = a.formattedAddress || formatAddressLine(a);
        const recPhoneFmt = formatIndianPhone(a.receiverPhone);
        const recLine = a.receiverName || recPhoneFmt
          ? `${a.forSomeoneElse ? 'Deliver to: ' : 'Call: '}${[a.receiverName, recPhoneFmt].filter(Boolean).join(' · ')}`
          : '';
        return `
        <div class="addr-card ${a.isDefault ? 'default' : ''}">
          <div class="addr-card-hd">
            <div class="addr-card-title">
              <strong>${esc(a.addressType || a.label || 'Home')}</strong>
              ${a.isDefault ? '<span class="badge b-green">Default</span>' : ''}
              ${a.forSomeoneElse ? '<span class="badge b-amber">Someone Else</span>' : ''}
            </div>
          </div>
          <div class="addr-card-body">${esc(formatted)}</div>
          ${recLine ? `<div class="addr-card-rec">${esc(recLine)}</div>` : ''}
          <div class="addr-actions">
            <button class="btn btn-cobalt btn-sm" data-addr-use="${esc(a.id)}" type="button">Use for Checkout</button>
            ${a.isDefault ? '' : `<button class="btn btn-outline btn-sm" data-addr-default="${esc(a.id)}" type="button">Set Default</button>`}
            <button class="btn btn-outline btn-sm" data-addr-edit="${esc(a.id)}" type="button">Edit</button>
            <button class="btn btn-danger btn-sm" data-addr-del="${esc(a.id)}" type="button">Delete</button>
          </div>
        </div>`;
      })
      .join('');

    listEl.querySelectorAll('[data-addr-use]').forEach((b) =>
      b.addEventListener('click', () => {
        const addr = state.addresses.find((x) => x.id === b.dataset.addrUse);
        if (!addr) return;
        applyAddressToCheckout(addr, true);
        toast(`Selected "${addr.addressType || 'Address'}" for checkout.`, 'success');
        if (state.cart.length || state.bulkDraftLegs?.length) {
          renderCheckoutModal();
          openModal('checkoutModal');
        }
      })
    );
    listEl.querySelectorAll('[data-addr-default]').forEach((b) =>
      b.addEventListener('click', async () => {
        try {
          const r = await api(`/api/profile/addresses/${b.dataset.addrDefault}`, { method: 'PUT', body: { isDefault: true } });
          state.addresses = r.addresses || [];
          renderProfileAddresses();
          renderCheckoutSavedAddresses();
          toast('Default address updated.', 'success');
        } catch (err) {
          toast(err.message, 'error');
        }
      })
    );
    listEl.querySelectorAll('[data-addr-edit]').forEach((b) =>
      b.addEventListener('click', () => {
        const addr = state.addresses.find((x) => x.id === b.dataset.addrEdit);
        if (addr) openAddressEditor(addr);
      })
    );
    listEl.querySelectorAll('[data-addr-del]').forEach((b) =>
      b.addEventListener('click', async () => {
        try {
          const r = await api(`/api/profile/addresses/${b.dataset.addrDel}`, { method: 'DELETE' });
          state.addresses = r.addresses || [];
          if (state.selectedCheckoutAddrId === b.dataset.addrDel) state.selectedCheckoutAddrId = '';
          renderProfileAddresses();
          renderCheckoutSavedAddresses();
          toast('Address deleted.', 'success');
        } catch (err) {
          toast(err.message, 'error');
        }
      })
    );
  }

  function renderCheckoutSavedAddresses() {
    const wrap = $('checkoutSavedAddrWrap');
    const picker = $('checkoutSavedAddrPicker');
    const newBtn = $('checkoutNewAddrBtn');
    if (!wrap || !picker) return;
    const addrs = state.addresses || [];
    if (!state.user || !addrs.length) {
      wrap.classList.add('hidden');
      if (newBtn) newBtn.classList.add('hidden');
      picker.innerHTML = '';
      return;
    }
    wrap.classList.remove('hidden');
    if (newBtn) newBtn.classList.remove('hidden');
    picker.innerHTML = addrs
      .map((a) => {
        const isActive = state.selectedCheckoutAddrId === a.id;
        const summary = formatAddressLine(a);
        return `
        <button class="saved-addr-chip ${isActive ? 'active' : ''}" data-pick-addr="${esc(a.id)}" type="button">
          <strong>${esc(a.addressType || a.label || 'Home')}${a.isDefault ? ' <span class="badge b-green">Default</span>' : ''}</strong>
          <span>${esc(summary)}</span>
        </button>`;
      })
      .join('');
    picker.querySelectorAll('[data-pick-addr]').forEach((b) =>
      b.addEventListener('click', () => {
        const addr = state.addresses.find((x) => x.id === b.dataset.pickAddr);
        if (addr) {
          applyAddressToCheckout(addr, true);
          toast(`Filled "${addr.label || addr.addressType}"`, 'success');
        }
      })
    );
  }

  async function loadProfile() {
    populateProfileBulkSelector();
    if (!state.user) {
      state.addresses = [];
      if ($('profileDisplayName')) $('profileDisplayName').textContent = 'Your Account';
      if ($('profileAvatar')) $('profileAvatar').textContent = 'S';
      renderProfileAddresses();
      renderCheckoutSavedAddresses();
      return;
    }
    try {
      const data = await api('/api/profile');
      if ($('profileDisplayName')) $('profileDisplayName').textContent = data.user.name || 'Your Account';
      if ($('profileAvatar')) $('profileAvatar').textContent = String(data.user.name || data.user.email || 'S').charAt(0).toUpperCase();
      $('profileEmailLabel').textContent = `Signed in as ${data.user.email}`;
      $('profName').value = data.user.name || '';
      $('profPhone').value = data.savedReceiver?.phone || '';
      state.addresses = Array.isArray(data.addresses) ? data.addresses : [];
      renderProfileAddresses();
      renderCheckoutSavedAddresses();

      const defAddr = state.addresses.find((x) => x.isDefault) || state.addresses[0] || data.savedAddress || null;
      if (defAddr && !$('addrHouse').value) {
        applyAddressToCheckout(defAddr, Boolean(defAddr.id));
      } else if (data.savedReceiver?.phone && !$('recPhone').value) {
        $('recPhone').value = data.savedReceiver.phone;
      }
    } catch {
      renderProfileAddresses();
    }
  }

  function populateProfileBulkSelector() {
    const items = state.menu?.items || [];
    if (!items.length) {
      $('bulkItemSelect').innerHTML = '<option value="">Connect a live store location first</option>';
      $('bulkSizeSelect').innerHTML = '<option value="">Select item first</option>';
      $('bulkEstimateBox').textContent = 'Select your delivery location on the Order tab to load live bulk pricing.';
      return;
    }
    $('bulkItemSelect').innerHTML = items
      .map((i) => `<option value="${esc(i.skuId)}">${esc(i.name)} (${esc(i.category)})</option>`)
      .join('');
    updateProfileBulkSizes();
  }

  function updateProfileBulkSizes() {
    const item = (state.menu?.items || []).find((i) => String(i.skuId) === String($('bulkItemSelect').value));
    if (!item) return;
    $('bulkSizeSelect').innerHTML = (item.sizes || [])
      .map((s) => `<option value="${esc(s.sizeId)}" data-price="${Number(s.price || 0)}">${esc(s.name)} — ${inr(s.price)}</option>`)
      .join('');
    updateProfileBulkEstimate();
  }

  function updateProfileBulkEstimate() {
    const item = (state.menu?.items || []).find((i) => String(i.skuId) === String($('bulkItemSelect').value));
    const szOpt = $('bulkSizeSelect').selectedOptions[0];
    const qty = Math.max(2, Math.min(25, Number($('bulkQtyInput').value || 10)));
    if (!item || !szOpt) return;
    const sub = Number(szOpt.dataset.price || 0) * qty;
    const gst = Math.round(sub * 0.05 * 100) / 100;
    $('bulkEstimateBox').innerHTML = `<strong>${qty} × ${esc(item.name)}</strong> (${esc(
      szOpt.textContent.split(' — ')[0]
    )})<br/>Estimated Total incl. 5% GST: <strong>${inr2(sub + gst)}</strong>`;
  }

  function startBulkCheckoutFromProfile() {
    const item = (state.menu?.items || []).find((i) => String(i.skuId) === String($('bulkItemSelect').value));
    const szOpt = $('bulkSizeSelect').selectedOptions[0];
    const qty = Math.max(2, Math.min(25, Number($('bulkQtyInput').value || 10)));
    if (!item || !szOpt) return toast('Connect a deliverable store location on the Order tab first.', 'error');
    const sz = (item.sizes || []).find((s) => String(s.sizeId) === String(szOpt.value)) || (item.sizes || [])[0];
    const crustPool = Array.isArray(sz?.crusts) && sz.crusts.length ? sz.crusts : item.crusts || [];
    const cr = crustPool[0];
    const crExtra = getCrustPrice(cr);
    const baseSell = Number(sz?.price ?? szOpt.dataset.price ?? item.basePrice ?? 0);
    const baseMrp = Math.max(baseSell, Number(sz?.mrp ?? item.baseMrp ?? baseSell));
    const line = {
      skuId: item.skuId,
      variantSkuId: String((typeof cr === 'object' && cr?.skuId) || sz?.skuId || item.skuId),
      name: item.name,
      menuType: item.menuType || 'MAIN',
      sizeId: String((typeof cr === 'object' && cr?.sizeId) || sz?.sizeId || szOpt.value || '2'),
      sizeName: sz?.name || 'Standard',
      crust: getCrustName(cr),
      crustPrice: crExtra,
      toppings: [],
      childItems: [],
      quantity: 1,
      unitPrice: Math.round((baseSell + crExtra) * 100) / 100,
      unitMrp: Math.round((baseMrp + crExtra) * 100) / 100,
      image: item.image
    };
    state.bulkDraftLegs = Array.from({ length: qty }, (_, idx) => ({
      label: `Bundle #${idx + 1}`,
      items: [{ ...line }]
    }));
    renderCheckoutModal();
    openModal('checkoutModal');
  }

  // ---------- Clean Customer Checkout (ZERO promo/internal jargon) ----------
  function renderCheckoutModal() {
    const isBulk = Boolean(state.bulkDraftLegs?.length);
    $('checkoutModalTitle').textContent = isBulk
      ? `Bulk Order Checkout (${state.bulkDraftLegs.length} Bundles)`
      : 'Your Order';
    $('checkoutItemsHeading').textContent = isBulk ? `Bulk Bundles (${state.bulkDraftLegs.length})` : 'Review Items';
    $('clearBulkDraftBtn').classList.toggle('hidden', !isBulk);
    if ($('saveNewAddrRow')) $('saveNewAddrRow').classList.toggle('hidden', !state.user);

    renderCheckoutSavedAddresses();

    let sub = 0;
    let mrpTotal = 0;
    if (isBulk) {
      sub = state.bulkDraftLegs.reduce(
        (sum, leg) => sum + leg.items.reduce((s, i) => s + Number(i.unitPrice || 0) * i.quantity, 0),
        0
      );
      mrpTotal = state.bulkDraftLegs.reduce(
        (sum, leg) => sum + leg.items.reduce((s, i) => s + Math.max(Number(i.unitPrice || 0), Number(i.unitMrp || i.unitPrice || 0)) * i.quantity, 0),
        0
      );
      const sample = state.bulkDraftLegs[0].items[0];
      $('checkoutSlotsContainer').innerHTML = `
        <div class="slot-card">
          <div class="row-between">
            <strong>${state.bulkDraftLegs.length}× ${esc(sample.name)}</strong>
            <strong>${inr(sub)}</strong>
          </div>
          <p class="muted small mt-8">${esc(sample.sizeName)} · ${esc(sample.crust)} (${inr(sample.unitPrice)} each)</p>
          <p class="muted small mt-8">Your bundles will be tracked individually under Track once payment is confirmed.</p>
        </div>`;
    } else {
      sub = state.cart.reduce((s, i) => s + Number(i.unitPrice || 0) * i.quantity, 0);
      mrpTotal = state.cart.reduce((s, i) => s + Math.max(Number(i.unitPrice || 0), Number(i.unitMrp || i.unitPrice || 0)) * i.quantity, 0);
      $('checkoutSlotsContainer').innerHTML = state.cart.length
        ? state.cart
            .map((it, idx) => {
              const unitMrp = Math.max(Number(it.unitPrice || 0), Number(it.unitMrp || it.unitPrice || 0));
              const lineSell = Number(it.unitPrice || 0) * it.quantity;
              const lineMrp = unitMrp * it.quantity;
              const topLine = (it.toppings || []).length
                ? `<small class="muted" style="display:block">+ ${esc(it.toppings.map((t) => t.name).join(', '))}</small>`
                : '';
              const comboLine = (it.childItems || []).length
                ? `<small class="muted" style="display:block">Combo: ${esc(it.childItems.map((ch) => ch.name).join(', '))}</small>`
                : '';
              return `
            <div class="slot-card cart-line-card">
              <div class="cart-line-info">
                <strong>${esc(it.name)}</strong>
                <small class="muted">${esc(it.sizeName)}${it.crust && it.crust !== 'Standard' ? ` · ${esc(it.crust)}` : ''} (${inr(it.unitPrice)} ea)</small>
                ${topLine}${comboLine}
                <button class="edit-cart-btn" data-edit-cart="${idx}" type="button">✎ Edit customization</button>
              </div>
              <div class="cart-line-right">
                <div class="cart-line-stepper" aria-label="Change quantity">
                  <button data-cart-dec="${idx}" type="button" aria-label="Decrease quantity">&minus;</button>
                  <span>${it.quantity}</span>
                  <button data-cart-inc="${idx}" type="button" aria-label="Increase quantity">+</button>
                </div>
                <div class="price-block" style="align-items:flex-end">
                  <strong>${inr(lineSell)}</strong>
                  ${lineMrp > lineSell ? `<span class="mrp-strike">${inr(lineMrp)}</span>` : ''}
                </div>
                <button class="btn btn-ghost btn-sm" data-rm-cart="${idx}" type="button" aria-label="Remove item">&times;</button>
              </div>
            </div>`;
            })
            .join('')
        : '<div class="slot-card"><p class="muted small">Your cart is empty. Add items from the Order tab.</p></div>';

      const syncCartViews = () => {
        updateCartBadge(true);
        if (state.store?.deliverable) renderStoreAndMenu();
        renderCheckoutModal();
      };
      $('checkoutSlotsContainer').querySelectorAll('[data-edit-cart]').forEach((b) =>
        b.addEventListener('click', () => {
          const i = Number(b.dataset.editCart);
          if (!state.cart[i]) return;
          openCustomizer(state.cart[i].skuId, i);
        })
      );
      $('checkoutSlotsContainer').querySelectorAll('[data-cart-dec]').forEach((b) =>
        b.addEventListener('click', () => {
          const i = Number(b.dataset.cartDec);
          if (!state.cart[i]) return;
          if (state.cart[i].quantity > 1) state.cart[i].quantity -= 1;
          else state.cart.splice(i, 1);
          syncCartViews();
        })
      );
      $('checkoutSlotsContainer').querySelectorAll('[data-cart-inc]').forEach((b) =>
        b.addEventListener('click', () => {
          const i = Number(b.dataset.cartInc);
          if (!state.cart[i]) return;
          state.cart[i].quantity = Math.min(20, state.cart[i].quantity + 1);
          syncCartViews();
        })
      );
      $('checkoutSlotsContainer').querySelectorAll('[data-rm-cart]').forEach((b) =>
        b.addEventListener('click', () => {
          state.cart.splice(Number(b.dataset.rmCart), 1);
          syncCartViews();
        })
      );
    }

    const savings = Math.max(0, Math.round((mrpTotal - sub) * 100) / 100);
    const taxes = Math.round(sub * 0.05 * 100) / 100;
    const total = Math.round((sub + taxes) * 100) / 100;
    if ($('billMrpRow')) $('billMrpRow').classList.toggle('hidden', savings <= 0);
    if ($('billMrpTotal')) $('billMrpTotal').textContent = inr2(mrpTotal);
    if ($('billSavingsRow')) $('billSavingsRow').classList.toggle('hidden', savings <= 0);
    if ($('billSavings')) $('billSavings').textContent = `-${inr2(savings)}`;
    $('billSubtotal').textContent = inr2(sub);
    $('billTaxes').textContent = inr2(taxes);
    $('billTotal').textContent = inr2(total);
    $('checkoutWalletLabel').textContent = `Balance: ${inr2(state.walletBalance)}`;
    if (state.user && !$('recName').value) $('recName').value = state.user.name;
    syncTypePills('checkoutAddrTypePills', 'addrType', $('addrType')?.value || 'Home');
    updateSomeoneElseUI('checkout');
    updateAddressPreview('checkout');

    const hasItems = isBulk || state.cart.length > 0;
    const deliverable = Boolean(state.store?.deliverable);
    const submitBtn = $('placeOrderSubmitBtn');
    if (submitBtn) submitBtn.disabled = !hasItems || !deliverable;
    if (!hasItems) {
      setCheckoutValidationBanner('Add at least one item from the Order tab to continue.', 'warn');
    } else if (!deliverable) {
      setCheckoutValidationBanner("Domino's does not deliver to the selected location yet. Update your delivery area first.", 'err');
    } else {
      setCheckoutValidationBanner('Checking live store menu, prices & delivery readiness…', '');
      scheduleCheckoutValidation();
    }
  }

  function setCheckoutValidationBanner(msg, kind = '') {
    const el = $('checkoutValidationBanner');
    if (!el) return;
    if (!msg) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    el.className = `checkout-val-banner mt-12${kind ? ` ${kind}` : ''}`;
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  function buildCheckoutAddressPayload() {
    const silentGeo = getSilentGeoFields();
    const saved = state.selectedCheckoutAddrId
      ? (state.addresses || []).find((a) => a.id === state.selectedCheckoutAddrId)
      : null;
    const useSavedCoords = saved && hasValidCoordsClient(saved.lat, saved.lng);
    return {
      houseNo: cleanAddrText($('addrHouse').value, 120),
      landmark: cleanAddrText($('addrLandmark').value, 140),
      addressType: $('addrType').value || 'Home',
      city: cleanAddrText((saved?.city || silentGeo.city || ''), 80),
      pincode: normPincode(saved?.pincode || silentGeo.pincode || ''),
      street: cleanAddrText((saved?.street || silentGeo.street || ''), 140),
      lat: useSavedCoords ? Number(saved.lat) : silentGeo.lat,
      lng: useSavedCoords ? Number(saved.lng) : silentGeo.lng
    };
  }

  function scheduleCheckoutValidation() {
    clearTimeout(checkoutValidateTimer);
    checkoutValidateTimer = setTimeout(() => {
      validateCheckoutCart({ silent: true });
    }, 180);
  }

  async function validateCheckoutCart({ silent = false } = {}) {
    const isBulk = Boolean(state.bulkDraftLegs?.length);
    const itemsToCheck = isBulk ? state.bulkDraftLegs[0]?.items || [] : state.cart;
    if (!itemsToCheck.length) return { ok: false, error: 'Cart is empty.' };
    if (!state.store?.deliverable) {
      setCheckoutValidationBanner("Domino's does not deliver to this location yet.", 'err');
      if ($('placeOrderSubmitBtn')) $('placeOrderSubmitBtn').disabled = true;
      return { ok: false, error: "Domino's does not deliver to this location yet." };
    }
    try {
      const addr = buildCheckoutAddressPayload();
      const data = await api('/api/cart/validate', {
        method: 'POST',
        body: {
          storeId: state.store?.storeId || state.store?.cacheKey || '',
          cacheKey: state.store?.cacheKey || '',
          items: itemsToCheck,
          address: addr,
          receiver: {
            forSomeoneElse: Boolean($('recSomeoneElse')?.checked),
            name: cleanAddrText($('recName')?.value || '', 80),
            phone: normIndianPhone($('recPhone')?.value || '')
          },
          requireAddress: false
        }
      });
      if ($('placeOrderSubmitBtn')) $('placeOrderSubmitBtn').disabled = false;
      const changedN = (data.priceChanges || []).length;
      if (changedN && !isBulk) {
        setCheckoutValidationBanner(
          `Live store updated ${changedN} item price${changedN > 1 ? 's' : ''}. New subtotal ${inr2(data.subtotal)} (+GST ${inr2(data.taxes)} = ${inr2(data.payableTotal)}).`,
          'warn'
        );
      } else if (data.sessionAvailable === false) {
        setCheckoutValidationBanner(
          `Cart verified (${inr2(data.payableTotal)} incl. GST). Order will be queued until a live Domino's store session is ready.`,
          'warn'
        );
      } else {
        setCheckoutValidationBanner(
          `✓ Live cart & prices verified with ${data.store?.name || "Domino's"} (${inr2(data.payableTotal)} incl. 5% GST).`,
          'ok'
        );
      }
      return data;
    } catch (err) {
      setCheckoutValidationBanner(err.message || 'Could not validate cart right now.', 'err');
      if (!silent) toast(err.message || 'Cart validation failed.', 'error');
      return { ok: false, error: err.message, code: err.data?.code || '' };
    }
  }

  async function submitOrder() {
    if (!state.user) {
      openModal('authModal');
      return toast('Sign in with Google first to place your order.', 'info');
    }
    if (!state.store?.deliverable) {
      return toast("Domino's doesn't deliver to the selected location yet. Detect a deliverable area first.", 'error');
    }
    const isBulk = Boolean(state.bulkDraftLegs?.length);
    const legsInput = isBulk
      ? state.bulkDraftLegs
      : state.cart.length
      ? [{ label: 'Order', items: state.cart }]
      : [];
    if (!legsInput.length) return toast('Add at least one item first.', 'error');

    const addr = buildCheckoutAddressPayload();
    const receiver = {
      forSomeoneElse: $('recSomeoneElse').checked,
      name: cleanAddrText($('recName').value, 80),
      phone: normIndianPhone($('recPhone').value)
    };
    $('recPhone').value = receiver.phone;

    const checkoutIdMap = {
      houseNo: 'addrHouse',
      landmark: 'addrLandmark',
      receiverName: 'recName',
      receiverPhone: 'recPhone'
    };
    const v = validateAddressFormFields(
      {
        ...addr,
        forSomeoneElse: receiver.forSomeoneElse,
        receiverName: receiver.name,
        receiverPhone: receiver.phone
      },
      checkoutIdMap,
      { requireReceiver: true }
    );
    if (!v.ok) return toast(v.firstError, 'error');

    const payMethod = document.querySelector('input[name="payMethod"]:checked')?.value || 'qr_direct';
    const shouldSaveAddr = Boolean($('saveNewAddrCheck')?.checked);
    const payload = {
      storeId: state.store?.storeId || state.store?.cacheKey || '',
      cacheKey: state.store?.cacheKey || '',
      orderKind: isBulk ? 'bulk' : 'single',
      paymentMethod: payMethod,
      address: addr,
      receiver,
      legsInput
    };

    try {
      $('placeOrderSubmitBtn').disabled = true;
      const precheck = await validateCheckoutCart({ silent: true });
      if (!precheck.ok && ['ITEM_UNAVAILABLE', 'COMBO_SELECTION_REQUIRED', 'UNSERVICEABLE', 'MENU_NOT_LOADED', 'INVALID_PRICE'].includes(precheck.code)) {
        return toast(precheck.error || 'Please review your cart items before ordering.', 'error');
      }
      const data = await api('/api/orders', { method: 'POST', body: payload });
      if ((data.priceChanges || []).length) {
        toast(`Live menu synced ${data.priceChanges.length} updated price${data.priceChanges.length > 1 ? 's' : ''} before creating your order.`, 'info');
      }
      if (shouldSaveAddr) {
        try {
          const saved = await api('/api/profile/addresses', {
            method: 'POST',
            body: {
              ...addr,
              label: addr.addressType || 'Home',
              receiverName: receiver.name,
              receiverPhone: receiver.phone,
              forSomeoneElse: receiver.forSomeoneElse,
              isDefault: state.addresses.length === 0
            }
          });
          state.addresses = saved.addresses || state.addresses;
          if (saved.address?.id) state.selectedCheckoutAddrId = saved.address.id;
          if ($('saveNewAddrCheck')) $('saveNewAddrCheck').checked = false;
          renderProfileAddresses();
          renderCheckoutSavedAddresses();
          toast(`Address saved (${addr.addressType})`, 'success');
        } catch (saveErr) {
          toast(`Order placed, but address could not be saved: ${saveErr.message}`, 'info');
        }
      }
      state.walletBalance = Number(data.walletBalance || 0);
      renderAuthUI();
      if (isBulk) state.bulkDraftLegs = null;
      else {
        state.cart = [];
        updateCartBadge();
        if (state.store?.deliverable) renderStoreAndMenu();
      }
      closeModal('checkoutModal');

      if (data.qr) {
        $('orderQrCodeLabel').textContent = `Order ${data.order.orderCode}`;
        $('orderQrImg').src = data.qr.qrDataUrl;
        $('orderQrAmount').textContent = inr2(data.order.grandTotal);
        $('orderQrPayee').textContent = `UPI: ${data.qr.upiId} (${data.qr.upiName})`;
        $('orderProofOrderId').value = data.order.id;
        $('orderProofUtr').value = '';
        if ($('orderProofFile')) $('orderProofFile').value = '';
        openModal('orderQrModal');
      } else {
        toast(`Order ${data.order.orderCode} placed! Live updates appear under Track.`, 'success');
        switchView('orders');
      }
    } catch (err) {
      if (err.data?.field && checkoutIdMap[err.data.field]) {
        setFieldError(checkoutIdMap[err.data.field], err.message);
        $(checkoutIdMap[err.data.field])?.focus();
      }
      setCheckoutValidationBanner(err.message, 'err');
      toast(err.message, 'error');
    } finally {
      $('placeOrderSubmitBtn').disabled = !(isBulk || state.cart.length) || !state.store?.deliverable;
    }
  }

  // ---------- Wallet ----------
  async function loadWallet() {
    if (!state.user) {
      $('walletBalanceValue').textContent = '₹0.00';
      $('walletUpiId').textContent = 'Sign in to view UPI';
      $('walletRequestsBody').innerHTML = '<tr><td colspan="5" class="muted">Sign in to view your deposit requests.</td></tr>';
      $('walletLedgerBody').innerHTML = '<tr><td colspan="5" class="muted">Sign in to view your transaction history.</td></tr>';
      return;
    }
    try {
      const data = await api('/api/wallet');
      state.walletBalance = Number(data.balance || 0);
      state.upiId = data.upiId || '';
      state.upiName = data.upiName || '';
      $('walletBalanceValue').textContent = inr2(data.balance);
      $('walletUpiId').textContent = data.upiId ? `${data.upiId} (${data.upiName})` : 'UPI not configured yet';
      $('walletRequestsBody').innerHTML = data.requests.length
        ? data.requests
            .map(
              (r) => `<tr>
                <td>${fmtTime(r.createdAt)}</td>
                <td><strong>${inr2(r.amount)}</strong></td>
                <td><code>${esc(r.utr || 'Screenshot')}</code></td>
                <td>${esc(String(r.purpose || '').replace('_', ' '))}</td>
                <td>${statusBadge(r.status)}</td>
              </tr>`
            )
            .join('')
        : '<tr><td colspan="5" class="muted">No deposit requests yet.</td></tr>';
      $('walletLedgerBody').innerHTML = data.ledger.length
        ? data.ledger
            .map(
              (l) => `<tr>
                <td>${fmtTime(l.createdAt)}</td>
                <td><span class="badge ${l.type === 'credit' ? 'b-green' : 'b-amber'}">${esc(l.type)}</span></td>
                <td>${esc(l.description)}</td>
                <td><strong>${l.type === 'credit' ? '+' : '-'}${inr2(l.amount)}</strong></td>
                <td>${inr2(l.balanceAfter)}</td>
              </tr>`
            )
            .join('')
        : '<tr><td colspan="5" class="muted">No transactions yet.</td></tr>';
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function generateWalletQr() {
    if (!state.user) return openModal('authModal');
    const amount = Number($('depositAmountInput').value || 0);
    try {
      const data = await api('/api/wallet/qr', { method: 'POST', body: { amount, purpose: 'wallet_deposit' } });
      $('walletQrImage').src = data.qrDataUrl;
      $('walletQrAmountLabel').textContent = `Pay ${inr2(data.amount)}`;
      $('walletQrPayeeLabel').textContent = `${data.upiName} · ${data.upiId}`;
      $('walletUpiDeepLink').href = data.uri;
      $('walletQrBox').classList.remove('hidden');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  // ---------- Track Orders (Active Order Hero + 15s Auto-Refresh + Rider Card) ----------
  const ACTIVE_ORDER_STATUSES = new Set(['PENDING_PAYMENT', 'PAYMENT_CONFIRMED', 'PROCESSING', 'AWAITING_CONFIRMATION', 'ORDER_PLACED', 'PREPARING', 'OUT_FOR_DELIVERY', 'PARTIAL_ATTENTION']);

  function stopOrdersAutoPoll() {
    if (state.ordersPollTimer) {
      clearInterval(state.ordersPollTimer);
      state.ordersPollTimer = null;
    }
    $('ordersAutoRefreshChip')?.classList.add('hidden');
  }

  function ensureOrdersAutoPoll(activeOrders) {
    const onOrdersView = $('viewOrders')?.classList.contains('active');
    if (!onOrdersView || !activeOrders.length || !state.user) {
      stopOrdersAutoPoll();
      return;
    }
    $('ordersAutoRefreshChip')?.classList.remove('hidden');
    if (state.ordersPollTimer) return;
    state.ordersPollCountdown = 15;
    if ($('ordersAutoRefreshText')) $('ordersAutoRefreshText').textContent = `Auto-refresh ${state.ordersPollCountdown}s`;
    state.ordersPollTimer = setInterval(async () => {
      if (!$('viewOrders')?.classList.contains('active') || !state.user) {
        stopOrdersAutoPoll();
        return;
      }
      state.ordersPollCountdown -= 1;
      if (state.ordersPollCountdown <= 0) {
        state.ordersPollCountdown = 15;
        await loadUserOrders({ triggerLiveSync: true, silent: true });
      }
      if ($('ordersAutoRefreshText')) $('ordersAutoRefreshText').textContent = `Auto-refresh ${state.ordersPollCountdown}s`;
    }, 1000);
  }

  function renderOrderCardHtml(o, isActive) {
    const addrText = [o.address?.houseNo, o.address?.floorTower, o.address?.landmark].filter(Boolean).join(', ');
    return `
        <div class="order-card${isActive ? ' active-order-hero' : ''}">
          <div class="row-between">
            <div>
              <strong style="font-size:15.5px">${isActive ? '<span class="pulse-dot"></span>' : ''}${esc(o.orderCode)}</strong>
              ${o.type === 'bulk' ? `<span class="badge b-dark">BULK · ${o.bundleCount || o.batchSize}</span>` : ''}
              ${statusBadge(o.status)}
              <div class="muted small mt-8">${fmtTime(o.createdAt)} · ${esc(o.store?.name || 'Domino\'s Store')}</div>
            </div>
            <div style="text-align:right">
              <div class="price">${inr2(o.grandTotal)}</div>
              ${Number(o.totalSavings || 0) > 0 ? `<span class="save-pill">Saved ${inr(o.totalSavings)}</span>` : ''}
              <div><small class="muted">Payment: ${esc(o.paymentStatus)}</small></div>
            </div>
          </div>
          <div class="order-meta">
            <div><strong>Deliver To (${esc(o.address?.addressType || 'Home')})</strong><br/>${esc(addrText || o.address?.formattedAddress || '')}</div>
            <div><strong>Receiver</strong><br/>${esc(o.receiver?.name || '')} · ${esc(o.receiver?.phone || '')} ${o.receiver?.forSomeoneElse ? '<span class="badge b-blue">Someone Else</span>' : ''}</div>
            <div><strong>Live Status</strong><br/>${o.cancellationReason ? `<span style="color:var(--red);font-weight:700">Cancelled: ${esc(o.cancellationReason)}</span>` : o.etaMinutes ? `<strong>ETA ${o.etaMinutes} min</strong>` : esc(o.status.replace(/_/g, ' '))}</div>
          </div>
          <div class="legs-grid">
            ${(o.legs || [])
              .map(
                (l) => `
              <div class="leg-card">
                <div class="row-between"><strong>${esc(l.label)}</strong>${statusBadge(l.status)}</div>
                ${stepProgressBar(l.status)}
                <div class="order-item-pills">
                  ${(l.items || [])
                    .map((i) => {
                      const opts = [i.sizeName, i.crust && i.crust !== 'Standard' ? i.crust : ''].filter(Boolean).join(' · ');
                      const tops = (i.toppings || []).length ? `+ ${(i.toppings || []).map((t) => t.name).join(', ')}` : '';
                      const chs = (i.childItems || []).length ? `Combo: ${(i.childItems || []).map((c) => c.name).join(', ')}` : '';
                      return `<div><strong>${i.quantity}× ${esc(i.name)}</strong>${opts ? ` <small>(${esc(opts)})</small>` : ''}${tops ? `<small style="display:block">${esc(tops)}</small>` : ''}${chs ? `<small style="display:block">${esc(chs)}</small>` : ''}</div>`;
                    })
                    .join('')}
                </div>
                <div class="muted small">${esc(l.stepLabel || '')}</div>
                ${
                  !l.dominosOrderId && (l.cartSynced || l.addressValidated || l.cartError)
                    ? `<div class="muted small">${l.cartSynced ? `✓ Synced with store${l.liveCartGrandTotal ? ` (${inr2(l.liveCartGrandTotal)})` : ''}` : ''}${l.addressValidated ? ' · Address verified' : ''}${l.cartError ? ` <span style="color:#b45309">· ${esc(l.cartError)}</span>` : ''}</div>`
                    : ''
                }
                ${l.dominosOrderId ? `<div>Domino's Order #: <code>#${esc(l.dominosOrderId)}</code></div>` : ''}
                ${l.riderPhone ? `<div class="rider-card-pro"><div><small>Delivery Partner</small><strong>${esc(l.riderName || 'Domino\'s Rider')} · ${esc(l.riderPhone)}</strong></div><div class="rider-actions"><a class="rider-call-btn" href="tel:${esc(l.riderPhone)}">Call Rider</a><button class="rider-copy-btn" data-copy-rider="${esc(l.riderPhone)}" type="button">Copy</button></div></div>` : ''}
                ${l.mapUrl ? `<a class="btn btn-outline btn-sm mt-8" href="${esc(l.mapUrl)}" target="_blank" rel="noopener">Open Live Map Tracking →</a>` : ''}
              </div>`
              )
              .join('')}
          </div>
        </div>`;
  }

  async function loadUserOrders({ triggerLiveSync = false, silent = false } = {}) {
    if (!state.user) {
      stopOrdersAutoPoll();
      $('userOrdersList').innerHTML =
        '<div class="surface"><p class="muted">Sign in with Google to track your live orders and rider contact numbers.</p></div>';
      return;
    }
    try {
      const data = await api('/api/orders/my');
      let orders = data.orders || [];
      if (triggerLiveSync) {
        const placedActive = orders.filter((o) =>
          (o.legs || []).some((l) => l.dominosOrderId && !['DELIVERED', 'CANCELLED'].includes(l.status))
        );
        for (const ao of placedActive.slice(0, 3)) {
          try {
            const syncRes = await api(`/api/orders/${ao.id}/sync-tracking`, { method: 'POST' });
            if (syncRes.order) {
              orders = orders.map((x) => (x.id === ao.id ? syncRes.order : x));
            }
          } catch {}
        }
      }
      if (!orders.length) {
        stopOrdersAutoPoll();
        $('userOrdersList').innerHTML =
          '<div class="surface"><p class="muted">No orders yet. Pick your delivery location on the <strong>Order</strong> tab to begin.</p></div>';
        return;
      }
      const activeOrders = orders.filter((o) => ACTIVE_ORDER_STATUSES.has(o.status));
      const pastOrders = orders.filter((o) => !ACTIVE_ORDER_STATUSES.has(o.status));
      const sections = [];
      if (activeOrders.length) {
        sections.push(`<div class="orders-section-label">Active Orders (${activeOrders.length})</div>`);
        sections.push(activeOrders.map((o) => renderOrderCardHtml(o, true)).join(''));
      }
      if (pastOrders.length) {
        sections.push(`<div class="orders-section-label mt-12">Order History (${pastOrders.length})</div>`);
        sections.push(pastOrders.map((o) => renderOrderCardHtml(o, false)).join(''));
      }
      $('userOrdersList').innerHTML = sections.join('');
      $('userOrdersList').querySelectorAll('[data-copy-rider]').forEach((b) =>
        b.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(b.dataset.copyRider);
            toast(`Copied rider mobile ${b.dataset.copyRider}`, 'success');
          } catch {
            toast(`Rider mobile: ${b.dataset.copyRider}`, 'info');
          }
        })
      );
      ensureOrdersAutoPoll(activeOrders);
    } catch (err) {
      if (!silent) toast(err.message, 'error');
    }
  }

  // ---------- Support Chat ----------
  async function loadSupportThreads(isAdminMode = false) {
    if (!state.user) {
      if (!isAdminMode) {
        $('userChatMessages').innerHTML =
          '<p class="muted small">Sign in with Google to start a support conversation or attach screenshots.</p>';
      }
      return;
    }
    try {
      const data = await api('/api/support/threads');
      const threads = data.threads || [];
      $('supportLimitBadge').textContent = `${data.limits.msgsPerMinute} msgs/min · ${data.limits.imagesPerHour} imgs/hr`;

      if (!isAdminMode) {
        if (!state.activeThreadId && threads.length) state.activeThreadId = threads[0].id;
        $('userThreadsRow').innerHTML = threads
          .map(
            (t) =>
              `<button class="toggle-chip ${t.id === state.activeThreadId ? 'active' : ''}" data-uthr="${esc(t.id)}" type="button">${esc(t.subject.slice(0, 28))}</button>`
          )
          .join('');
        $('userThreadsRow')
          .querySelectorAll('button')
          .forEach((b) =>
            b.addEventListener('click', () => {
              state.activeThreadId = b.dataset.uthr;
              loadSupportThreads(false);
            })
          );
        renderChatMessages(
          threads.find((t) => t.id === state.activeThreadId),
          'userChatMessages',
          'supportThreadTitle'
        );
      } else {
        if (!state.adminActiveThreadId && threads.length) state.adminActiveThreadId = threads[0].id;
        $('adminThreadsList').innerHTML = threads.length
          ? threads
              .map(
                (t) => `<button class="thread-row ${t.id === state.adminActiveThreadId ? 'active' : ''}" data-athr="${esc(t.id)}" type="button">
                  <div class="row-between"><strong>${esc(t.userName)}</strong>${statusBadge(t.status)}</div>
                  <div class="muted small mt-8">${esc(t.subject)}</div>
                </button>`
              )
              .join('')
          : '<p class="muted small">No support threads yet.</p>';
        $('adminThreadsList')
          .querySelectorAll('button')
          .forEach((b) =>
            b.addEventListener('click', () => {
              state.adminActiveThreadId = b.dataset.athr;
              loadSupportThreads(true);
            })
          );
        renderChatMessages(
          threads.find((t) => t.id === state.adminActiveThreadId),
          'adminChatMessages',
          'adminActiveThreadTitle'
        );
      }
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function renderChatMessages(thread, boxId, titleId) {
    if (!thread) {
      $(titleId).textContent = 'Start a new conversation';
      $(boxId).innerHTML = '<p class="muted small">Send a message or attach an image to reach support.</p>';
      return;
    }
    $(titleId).textContent = `${thread.subject} (${thread.status})`;
    $(boxId).innerHTML = (thread.messages || [])
      .map(
        (m) => `
      <div class="bubble ${esc(m.senderRole)}">
        <strong>${esc(m.senderName)}</strong>
        ${m.text ? `<div>${esc(m.text)}</div>` : ''}
        ${m.imageUrl ? `<a href="${esc(m.imageUrl)}" target="_blank" rel="noopener"><img src="${esc(m.imageUrl)}" alt="attachment" /></a>` : ''}
        <small>${fmtTime(m.createdAt)}</small>
      </div>`
      )
      .join('');
    $(boxId).scrollTop = $(boxId).scrollHeight;
  }

  // ---------- 6-Box OTP Input Wiring ----------
  function getOtpBoxesValue() {
    return Array.from(document.querySelectorAll('#onboardOtpBoxes .otp-box'))
      .map((el) => el.value.trim())
      .join('');
  }
  function clearOtpBoxes() {
    document.querySelectorAll('#onboardOtpBoxes .otp-box').forEach((el) => {
      el.value = '';
    });
  }
  function initOtpBoxes() {
    const boxes = Array.from(document.querySelectorAll('#onboardOtpBoxes .otp-box'));
    boxes.forEach((box, idx) => {
      box.addEventListener('input', () => {
        const clean = box.value.replace(/\D/g, '');
        box.value = clean.slice(0, 1);
        if (clean.length > 1) {
          clean
            .slice(0, boxes.length - idx)
            .split('')
            .forEach((d, k) => {
              boxes[idx + k].value = d;
            });
          boxes[Math.min(boxes.length - 1, idx + clean.length - 1)].focus();
        } else if (box.value && idx < boxes.length - 1) {
          boxes[idx + 1].focus();
        }
      });
      box.addEventListener('keydown', (e) => {
        if (e.key === 'Backspace' && !box.value && idx > 0) {
          boxes[idx - 1].value = '';
          boxes[idx - 1].focus();
        }
      });
      box.addEventListener('paste', (e) => {
        const digits = (e.clipboardData?.getData('text') || '').replace(/\D/g, '').slice(0, boxes.length);
        if (!digits) return;
        e.preventDefault();
        digits.split('').forEach((d, k) => {
          boxes[k].value = d;
        });
        boxes[Math.min(boxes.length - 1, digits.length - 1)].focus();
      });
    });
  }

  function showOtpTrace(msg, showFixProxy = false) {
    const box = $('otpLiveTraceBox');
    $('otpLiveTraceText').textContent = msg;
    $('otpFixProxyBtn').classList.toggle('hidden', !showFixProxy);
    box.classList.remove('hidden');
  }
  function hideOtpTrace() {
    $('otpLiveTraceBox').classList.add('hidden');
  }

  // ---------- ADMIN OPS CONSOLE ----------
  async function loadAdminAll() {
    if (!state.user?.isAdmin) return;
    await Promise.all([
      loadAdminOverview(),
      loadAdminHealthCheck(),
      loadAdminAccounts(),
      loadAdminOrders(),
      loadAdminConnections(),
      loadAdminMenuAudit(),
      loadAdminPromos(),
      loadAdminGiftCards(),
      loadAdminWallets(),
      loadSupportThreads(true)
    ]);
  }

  function renderSpeedCard(title, stats, isActive, poolSockets) {
    const s = stats || {};
    const avg = s.avgMs !== null && s.avgMs !== undefined ? `${s.avgMs}ms` : '—';
    const p95 = s.p95Ms !== null && s.p95Ms !== undefined ? `${s.p95Ms}ms` : '—';
    const okPct = s.successRate !== null && s.successRate !== undefined ? `${s.successRate}%` : '—';
    const cState = String(s.circuitState || 'closed').toUpperCase();
    const badgeCls = cState === 'OPEN' ? 'b-red' : cState === 'DEGRADED' ? 'b-amber' : 'b-green';
    const samples = Array.isArray(s.samples) ? s.samples : [];
    const maxSample = Math.max(100, ...samples);
    const sparkHtml = samples.length
      ? samples
          .map((ms) => {
            const pct = Math.max(12, Math.round((ms / maxSample) * 100));
            const cls = ms > 2500 ? 'bad' : ms > 900 ? 'slow' : '';
            return `<span class="spark-bar ${cls}" style="height:${pct}%" title="${ms} ms"></span>`;
          })
          .join('')
      : '<span class="spark-empty">Waiting for live requests…</span>';

    return `
      <div class="speed-card ${isActive ? 'active-route' : ''}">
        <div class="speed-card-hd">
          <strong>${esc(title)}</strong>
          <div class="btn-row">
            ${isActive ? '<span class="badge b-blue">ACTIVE</span>' : ''}
            <span class="badge ${badgeCls}">${esc(cState)}</span>
          </div>
        </div>
        <div class="speed-metrics">
          <div class="sm-cell"><small>Avg</small><strong>${esc(avg)}</strong></div>
          <div class="sm-cell"><small>P95</small><strong>${esc(p95)}</strong></div>
          <div class="sm-cell"><small>Success</small><strong>${esc(okPct)}</strong></div>
          <div class="sm-cell"><small>Pool / Live</small><strong>${poolSockets} / ${s.inFlight || 0}</strong></div>
        </div>
        <div class="spark-row">${sparkHtml}</div>
        <small class="muted">${s.count || 0} req(s) · ${((s.bytes || 0) / 1024).toFixed(1)} KB${s.lastErrorMsg ? ` · Last err: ${esc(String(s.lastErrorMsg).slice(0, 40))}` : ''}</small>
      </div>`;
  }

  function renderSpeedTelemetry(speed, tuning) {
    if (!speed) return;
    const mode = String(tuning?.mode || speed.speedMode || 'auto');
    const routeLabel = speed.activeRoute === 'proxy' ? 'Proxy' : 'Direct';
    const modeCap = mode[0].toUpperCase() + mode.slice(1);
    if ($('adminModePill')) {
      $('adminModePill').textContent = `${routeLabel} · ${modeCap}`;
      $('adminModePill').className = speed.activeRoute === 'proxy' ? 'pill-tag cobalt full-w center-pill' : 'pill-tag full-w center-pill';
    }
    const note = tuning
      ? `${tuning.reason} (c=${tuning.concurrency}, delay=${tuning.delayMs}ms, burst=${tuning.burstMultiplier}×)`
      : `Active route: ${routeLabel} · Profile: ${modeCap}`;
    if ($('speedTuningNote')) $('speedTuningNote').textContent = note;
    if ($('overviewSpeedNote')) $('overviewSpeedNote').textContent = note;
    document.querySelectorAll('#speedModeSeg .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.speedMode === mode);
    });
    const html =
      renderSpeedCard('Direct Mode (No Proxy)', speed.direct, speed.activeRoute === 'direct', 64) +
      renderSpeedCard('Proxy Mode', speed.proxy, speed.activeRoute === 'proxy', 32);
    if ($('overviewSpeedGrid')) $('overviewSpeedGrid').innerHTML = html;
    if ($('labSpeedGrid')) $('labSpeedGrid').innerHTML = html;
  }

  const prevKpiValues = new Map();
  async function loadAdminOverview() {
    try {
      const data = await api('/api/admin/overview');
      const m = data.metrics;
      const rl = data.rateLimit;
      const items = [
        ['Orders', String(m.totalOrders)],
        ['Pending Pay', String(m.pendingPayments)],
        ['Legs Placed', `${m.placedLegs}/${m.totalLegs}`],
        ['Live Sessions', `${m.activeAccounts}/${m.totalAccounts}`],
        ['Hidden Promos', String(m.activePromos)],
        ['GC Vault', inr(m.availableGiftBalance)],
        ['Requests', `${rl.dailyRequestsUsed}/${rl.dailyRequestsLimit}`],
        ['Open Tickets', String(m.openSupportThreads)]
      ];
      $('adminKpiRow').innerHTML = items
        .map(([lbl, val]) => {
          const changed = prevKpiValues.has(lbl) && prevKpiValues.get(lbl) !== val;
          prevKpiValues.set(lbl, val);
          return `<div class="kpi-card"><small>${esc(lbl)}</small><strong class="${changed ? 'kpi-bump' : ''}">${esc(val)}</strong></div>`;
        })
        .join('');
      if (rl?.speed) renderSpeedTelemetry(rl.speed, null);
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function loadAdminHealthCheck() {
    try {
      const data = await api('/api/admin/health-check');
      const banner = $('healthOverallBanner');
      banner.className = `health-banner mt-12 ${esc(data.overall)}`;
      banner.textContent = `Overall: ${String(data.overall).toUpperCase()} · ${fmtTime(data.checkedAt)} · ${data.engine.activeBatches} active batch(es) · ${data.engine.busySessionsCount} locked · ${data.engine.closedSessionsCount} auto-closed`;
      $('healthChecksGrid').innerHTML = (data.checks || [])
        .map(
          (c) => `
          <div class="health-card">
            <div class="row-between">
              <strong>${esc(c.name)}</strong>
              <span class="badge ${c.status === 'healthy' ? 'b-green b-live' : c.status === 'error' ? 'b-red' : 'b-amber'}">${esc(c.status)}</span>
            </div>
            <div class="muted small">${esc(c.detail)}</div>
          </div>`
        )
        .join('');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  let accLoadSeq = 0;
  async function loadAdminAccounts(flash = null) {
    const seq = ++accLoadSeq;
    try {
      const data = await api('/api/admin/accounts');
      if (seq !== accLoadSeq) return;
      const accs = data.accounts || [];
      const statsEl = $('sessionPoolStats');
      if (statsEl) {
        const countBy = (fn) => accs.filter(fn).length;
        const activeN = countBy((a) => a.status === 'active');
        const needsOtpN = countBy((a) => ['pending_otp', 'needs_otp', 'otp_sent', 'logged_out'].includes(String(a.status || '').toLowerCase()));
        const expiredN = countBy((a) => String(a.status || '').toLowerCase() === 'expired');
        const coolN = countBy((a) => ['cooldown', 'busy', 'locked'].includes(String(a.status || '').toLowerCase()));
        const pills = [
          `<span class="pool-pill active">${activeN} Active</span>`,
          `<span class="pool-pill warn">${needsOtpN} Needs OTP</span>`,
          expiredN ? `<span class="pool-pill err">${expiredN} Expired</span>` : '',
          coolN ? `<span class="pool-pill warn">${coolN} Cooldown/Busy</span>` : '',
          `<span class="pool-pill">${accs.length} Total</span>`
        ].filter(Boolean);
        statsEl.innerHTML = pills.join('');
      }
      const routerEl = $('sessionRouterStats');
      if (routerEl && data.sessionRouter) {
        const sr = data.sessionRouter;
        const stratLabel =
          sr.strategy === 'dedicated_menu_session'
            ? 'Dedicated Menu Session'
            : sr.strategy === 'sticky_user_round_robin'
            ? 'Sticky User + RR'
            : 'Round-Robin';
        routerEl.innerHTML = [
          `<span class="pool-pill active">Router: ${esc(stratLabel)}</span>`,
          sr.dedicatedMenuSessions ? `<span class="pool-pill ok">${sr.dedicatedMenuSessions} Menu-Only</span>` : '',
          `<span class="pool-pill">${sr.pinnedUsersCount || 0} Pinned Users</span>`,
          `<span class="pool-pill">${sr.busyLeases || 0} Busy Leases</span>`,
          `<span class="pool-pill">${sr.cachedAreas || 0} Cached Areas</span>`,
          `<span class="pool-pill">${sr.cacheHits || 0} Cache Hits</span>`,
          `<span class="pool-pill">${sr.coalescedHits || 0} Coalesced</span>`,
          sr.failovers ? `<span class="pool-pill warn">${sr.failovers} Failovers</span>` : '',
          sr.lastAssignedLabel ? `<span class="pool-pill">Last: ${esc(sr.lastAssignedLabel)}</span>` : ''
        ].filter(Boolean).join('');
      }
      const runnerSel = $('runnerAccountSelect');
      if (runnerSel) {
        const prevVal = runnerSel.value;
        runnerSel.innerHTML =
          `<option value="">(No session)</option>` +
          accs.map((a) => `<option value="${esc(a.id)}">${esc(a.label)} — ${esc(a.phone)}</option>`).join('');
        if (prevVal && accs.some((a) => a.id === prevVal)) runnerSel.value = prevVal;
      }
      if (!accs.length) {
        $('adminAccountsBody').innerHTML =
          '<tr><td colspan="7" class="muted">No real sessions saved yet. Send an OTP above or import JSON.</td></tr>';
        return;
      }
      $('adminAccountsBody').innerHTML = accs
        .map((a) => {
          const isAuto = a.categorySource === 'auto_detected';
          const cls = a.classification || null;
          const evLine = isAuto && cls
            ? `${cls.ordersCount || 0} orders · ${cls.addressesCount || 0} addr${cls.reorderItemsCount ? ` · ${cls.reorderItemsCount} reorder` : ''}`
            : cls?.status === 'failed'
            ? 'Auto-detect failed'
            : 'Manual';
          const tip = cls?.reason
            ? `${cls.reason}${cls.detectedAt ? ` (checked ${fmtTime(cls.detectedAt)})` : ''}`
            : 'Will auto-detect after OTP verification or click Auto-Detect';
          const assignedUsers = Array.isArray(a.assignedUsers) ? a.assignedUsers : [];
          const userPills = assignedUsers
            .slice(0, 4)
            .map((u) => {
              const uLabel = typeof u === 'string' ? u : u?.userId || u?.label || u?.name || 'user';
              return `<span class="acc-meta-pill user-pin" title="Pinned customer session">user:${esc(String(uLabel).slice(0, 18))}</span>`;
            })
            .join('') +
            (assignedUsers.length > 4 ? `<span class="acc-meta-pill user-pin">+${assignedUsers.length - 4} users</span>` : '');
          const metaPills = [
            a.menuOnly ? `<span class="acc-meta-pill user-pin" title="Reserved for menu & store lookups (orders skip unless needed)">MENU ONLY</span>` : '',
            userPills,
            a.cartIdPreview ? `<span class="acc-meta-pill" title="Captured Domino's cartId">cart:${esc(a.cartIdPreview)}</span>` : '',
            a.selectedStoreName ? `<span class="acc-meta-pill" title="Bound delivery store">${esc(a.selectedStoreName)}</span>` : '',
            Number(a.walletBalance) > 0 ? `<span class="acc-meta-pill" title="Domino's Wallet">₹${Number(a.walletBalance).toFixed(0)}</span>` : '',
            Number(a.loyaltyPoints) > 0 ? `<span class="acc-meta-pill" title="Domino's Loyalty Points">${Number(a.loyaltyPoints)} pts</span>` : ''
          ].filter(Boolean).join('');
          const flashCls =
            flash && flash.id === a.id
              ? flash.kind === 'err'
                ? 'row-flash-err'
                : flash.kind === 'info'
                ? 'row-flash-info'
                : 'row-flash-ok'
              : '';
          const statusSub = a.lastError
            ? `<span class="acc-subnote err" title="${esc(a.lastError)}">${esc(a.lastError)}</span>`
            : a.lastRefreshedAt
            ? `<span class="acc-subnote" title="Last verified live">Synced ${fmtTime(a.lastRefreshedAt)}</span>`
            : '';
          return `<tr class="${flashCls}" data-acc-row="${esc(a.id)}">
            <td><strong>${esc(a.label)}</strong></td>
            <td><code>${esc(a.phone)}</code></td>
            <td>
              <div class="cat-cell" title="${esc(tip)}">
                <div class="cat-badges">
                  <span class="badge ${a.category === 'old' ? 'b-dark' : a.category === 'used' ? 'b-blue' : 'b-green'}">${esc(a.category)}</span>
                  ${isAuto ? '<span class="badge b-auto">AUTO-DETECTED</span>' : ''}
                </div>
                <span class="cat-evidence">${esc(evLine)}</span>
              </div>
            </td>
            <td>
              <code>${esc(a.sessionPreview || 'none')}</code>
              ${metaPills ? `<div class="acc-meta-line">${metaPills}</div>` : ''}
            </td>
            <td><div class="status-cell">${statusBadge(a.status)}${statusSub}</div></td>
            <td>${a.ordersToday}/${a.dailyOrderCap}</td>
            <td>
              <div class="btn-row">
                <button class="btn btn-outline btn-sm" data-otp-send="${esc(a.id)}" type="button">Send OTP</button>
                <button class="btn btn-outline btn-sm" data-otp-verify="${esc(a.id)}" data-otp-phone="${esc(a.phone)}" type="button">Verify</button>
                <button class="btn ${a.menuOnly ? 'btn-emerald' : 'btn-outline'} btn-sm" data-acc-menu-only="${esc(a.id)}" data-menu-only="${a.menuOnly ? '1' : '0'}" type="button" title="Use this account strictly for menu & store lookup">${a.menuOnly ? 'Menu: ON' : 'Menu Only'}</button>
                <button class="btn btn-cobalt btn-sm" data-acc-detect="${esc(a.id)}" type="button" ${a.hasSession ? '' : 'disabled'}>Auto-Detect</button>
                <button class="btn btn-outline btn-sm" data-acc-export="${esc(a.id)}" type="button" ${a.hasSession ? '' : 'disabled'} title="Copy portable session JSON backup">JSON</button>
                <button class="btn btn-outline btn-sm" data-acc-refresh="${esc(a.id)}" type="button" ${a.hasSession ? '' : 'disabled'}>Refresh</button>
                <button class="btn btn-outline btn-sm" data-acc-close="${esc(a.id)}" type="button">Close</button>
                <button class="btn btn-ghost btn-sm" data-acc-logout="${esc(a.id)}" data-acc-label="${esc(a.label)}" data-acc-phone="${esc(a.phone)}" type="button">Logout</button>
                <button class="btn btn-danger btn-sm" data-acc-del="${esc(a.id)}" data-acc-label="${esc(a.label)}" data-acc-phone="${esc(a.phone)}" type="button" title="Remove session from database">&times;</button>
              </div>
            </td>
          </tr>`;
        })
        .join('');

      $('adminAccountsBody')
        .querySelectorAll('[data-acc-menu-only]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            const id = b.dataset.accMenuOnly;
            const next = b.dataset.menuOnly !== '1';
            setBtnBusy(b, 'Saving…');
            try {
              await api(`/api/admin/accounts/${id}/menu-only`, { method: 'PATCH', body: { menuOnly: next } });
              toast(next ? 'Session reserved for menu & store discovery.' : 'Session returned to normal pool.', 'success');
              loadAdminAccounts({ id, kind: 'ok' });
            } catch (err) {
              toast(err.message || 'Could not update session role.', 'error');
              clearBtnBusy(b);
            }
          })
        );

      $('adminAccountsBody')
        .querySelectorAll('[data-acc-export]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            try {
              const r = await api(`/api/admin/accounts/${b.dataset.accExport}/export`);
              const txt = JSON.stringify(r.account || r, null, 2);
              await navigator.clipboard.writeText(txt);
              toast(`Copied session JSON for ${r.account?.phone || 'account'}!`, 'success');
            } catch (err) {
              toast(err.message || 'Could not copy session JSON.', 'error');
            }
          })
        );

      $('adminAccountsBody')
        .querySelectorAll('[data-acc-detect]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            const id = b.dataset.accDetect;
            setBtnBusy(b, 'Checking…');
            let kind = 'err';
            try {
              const r = await api(`/api/admin/accounts/${id}/detect-category`, { method: 'POST' });
              kind = 'ok';
              toast(`Auto-detected as ${String(r.category).toUpperCase()} (${r.classification?.reason || 'done'})`, 'success');
            } catch (err) {
              toast(err.message, 'error');
            } finally {
              clearBtnBusy(b);
              loadAdminAccounts({ id, kind });
              loadAdminOverview();
            }
          })
        );

      $('adminAccountsBody')
        .querySelectorAll('[data-otp-send]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            const id = b.dataset.otpSend;
            setBtnBusy(b, 'Sending…');
            try {
              const r = await api(`/api/admin/accounts/${id}/otp-send`, { method: 'POST' });
              hideOtpTrace();
              toast(r.message || 'Live SMS OTP sent!', 'success');
              $('otpModalAccId').value = id;
              $('otpModalPhone').textContent = r.account?.phone || 'mobile';
              $('otpModalCode').value = '';
              openModal('otpVerifyModal');
              loadAdminAccounts({ id, kind: 'info' });
            } catch (err) {
              const needsProxy = [403, 407].includes(err.status) || ['CLOUDFRONT_BLOCKED', 'PROXY_AUTH_FAILED', 'INVALID_PROXY_URL', 'PROXY_UNREACHABLE'].includes(err.data?.code) || String(err.message).includes('403');
              showOtpTrace(`HTTP ${err.status || 'ERR'} · ${err.message}`, needsProxy);
              toast(err.message, 'error');
            } finally {
              clearBtnBusy(b);
            }
          })
        );
      $('adminAccountsBody')
        .querySelectorAll('[data-otp-verify]')
        .forEach((b) =>
          b.addEventListener('click', () => {
            $('otpModalAccId').value = b.dataset.otpVerify;
            $('otpModalPhone').textContent = b.dataset.otpPhone || 'mobile';
            $('otpModalCode').value = '';
            openModal('otpVerifyModal');
          })
        );
      $('adminAccountsBody')
        .querySelectorAll('[data-acc-refresh]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            const id = b.dataset.accRefresh;
            setBtnBusy(b, 'Refreshing…');
            let kind = 'err';
            try {
              const r = await api(`/api/admin/accounts/${id}/refresh`, { method: 'POST' });
              kind = 'ok';
              toast(r.message || 'Session refreshed & verified live.', 'success');
            } catch (err) {
              toast(err.message || 'Session refresh failed.', 'error');
            } finally {
              clearBtnBusy(b);
              loadAdminAccounts({ id, kind });
              loadAdminOverview();
              loadAdminHealthCheck();
            }
          })
        );
      $('adminAccountsBody')
        .querySelectorAll('[data-acc-close]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            const id = b.dataset.accClose;
            setBtnBusy(b, 'Closing…');
            try {
              await api(`/api/admin/accounts/${id}/close`, { method: 'POST' });
              toast('Session handle & router lease closed.', 'info');
              loadAdminAccounts({ id, kind: 'info' });
              loadAdminOverview();
              loadAdminHealthCheck();
            } catch (err) {
              toast(err.message, 'error');
              clearBtnBusy(b);
            }
          })
        );
      $('adminAccountsBody')
        .querySelectorAll('[data-acc-logout]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            const id = b.dataset.accLogout;
            const name = b.dataset.accLabel || b.dataset.accPhone || 'this account';
            const phone = b.dataset.accPhone ? ` (${b.dataset.accPhone})` : '';
            if (!window.confirm(`Logout session "${name}"${phone}?\n\nThis clears its Domino's token, cart ID, and cached store/session data.`)) {
              return;
            }
            setBtnBusy(b, 'Logging out…');
            try {
              await api(`/api/admin/accounts/${id}/logout`, { method: 'POST' });
              toast(`Logged out "${name}" & cleared backend cache.`, 'success');
              loadAdminAccounts({ id, kind: 'info' });
              loadAdminOverview();
              loadAdminHealthCheck();
            } catch (err) {
              clearBtnBusy(b);
              toast(err.message, 'error');
            }
          })
        );
      $('adminAccountsBody')
        .querySelectorAll('[data-acc-del]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            const name = b.dataset.accLabel || b.dataset.accPhone || 'this account';
            const phone = b.dataset.accPhone ? ` (${b.dataset.accPhone})` : '';
            if (!window.confirm(`Permanently remove session "${name}"${phone}?\n\nThis deletes it from the database and wipes its cached store/session data. This cannot be undone.`)) {
              return;
            }
            b.disabled = true;
            try {
              const r = await api(`/api/admin/accounts/${b.dataset.accDel}`, { method: 'DELETE' });
              if (r.clearedAll) {
                state.menu = null;
                state.store = null;
                renderStoreAndMenu();
              }
              toast(`Removed "${name}" & cleared backend cache.`, 'success');
              loadAdminAccounts();
              loadAdminOverview();
              loadAdminHealthCheck();
            } catch (err) {
              b.disabled = false;
              toast(err.message, 'error');
            }
          })
        );
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function loadAdminOrders() {
    try {
      const [data, gcData] = await Promise.all([
        api('/api/admin/orders'),
        api('/api/admin/gift-cards').catch(() => ({ giftCards: [] }))
      ]);
      const orders = data.orders || [];
      const availGcs = (gcData.giftCards || []).filter((g) => g.status === 'available' && g.balance > 0);
      if (!orders.length) {
        $('adminOrdersList').innerHTML =
          '<div class="surface"><p class="muted">No orders yet. Customer orders and Profile bulk orders appear here for payment approval &amp; live dispatch.</p></div>';
        return;
      }
      $('adminOrdersList').innerHTML = orders
        .map((o) => {
          const isTerminal = ['CANCELLED', 'DELIVERED'].includes(o.status) || o.paymentStatus === 'refunded';
          return `
        <div class="order-card">
          <div class="row-between">
            <div>
              <strong style="font-size:15px">${esc(o.orderCode)}</strong>
              <span class="badge ${o.type === 'bulk' ? 'b-dark' : 'b-blue'}">${esc(o.type)} · ${o.batchSize} leg${o.batchSize > 1 ? 's' : ''}</span>
              ${statusBadge(o.paymentStatus)}
              ${statusBadge(o.status)}
              <div class="muted small mt-8">${esc(o.userName)} (${esc(o.userEmail)}) · UTR: <code>${esc(o.utr || '—')}</code> ${o.proofUrl ? `<a href="${esc(o.proofUrl)}" target="_blank" rel="noopener">Proof</a>` : ''}</div>
            </div>
            <div class="btn-row">
              <strong>${inr2(o.grandTotal)}</strong>
              ${
                !o.batchActive
                  ? `<button class="btn btn-emerald btn-sm" data-confirm-order="${esc(o.id)}" type="button" ${isTerminal ? 'disabled' : ''}>Confirm Paid &amp; Dispatch</button>`
                  : `<button class="btn btn-danger btn-sm" data-pause-order="${esc(o.id)}" type="button">Pause Batch</button>`
              }
              <button class="btn btn-cobalt btn-sm" data-sync-track="${esc(o.id)}" type="button">Sync Live Tracking</button>
              <button class="btn btn-outline btn-sm" data-cancel-order="${esc(o.id)}" type="button" ${o.status === 'CANCELLED' ? 'disabled' : ''}>Cancel &amp; Refund</button>
            </div>
          </div>
          <div class="order-meta">
            <div><strong>Address</strong><br/>${esc(o.address.houseNo)}, ${esc(o.address.landmark)}, ${esc(o.address.city)} ${esc(o.address.pincode)}</div>
            <div><strong>Receiver</strong><br/>${esc(o.receiver.name)} · ${esc(o.receiver.phone)}</div>
            <div>
              <strong>Push Rider</strong>
              <div class="inline-row mt-8">
                <input data-rider-name="${esc(o.id)}" placeholder="Name" value="${esc(o.riderName || '')}" />
                <input data-rider-phone="${esc(o.id)}" placeholder="Phone" value="${esc(o.riderPhone || '')}" />
                <button class="btn btn-dark btn-sm" data-push-rider="${esc(o.id)}" type="button">Push</button>
              </div>
            </div>
          </div>
          <div class="legs-grid">
            ${(o.legs || [])
              .map((l) => {
                const canMutate = !l.dominosOrderId && !['DELIVERED', 'CANCELLED'].includes(l.status);
                const cs = l.cartSummary || null;
                const gcOpts = availGcs
                  .map(
                    (g) =>
                      `<option value="${esc(g.id)}" data-bal="${esc(g.balance)}">****${esc(String(g.code).slice(-4))} (₹${Number(g.balance).toFixed(0)})</option>`
                  )
                  .join('');
                return `
              <div class="leg-card">
                <div class="row-between"><strong>${esc(l.label)}</strong>${statusBadge(l.status)}</div>
                ${stepProgressBar(l.status)}
                <div class="muted">${esc((l.items || []).map((i) => `${i.quantity}× ${i.name}`).join(', '))}</div>
                <div class="secret-box">
                  SESSION: ${esc(l.assignedAccountLabel || 'unassigned')} [${esc(l.assignedAccountCategory || l.preferredCategory)}]<br/>
                  PROMO: ${esc(l.hiddenPromoCode || 'none')} (-${inr(l.hiddenPromoDiscount || 0)}) · GC: ${l.hiddenGiftCardCode ? `****${esc(l.hiddenGiftCardCode.slice(-4))} (${inr(l.hiddenGiftCardAmount)})` : 'none'}
                  ${
                    l.dominosCartId
                      ? `<br/>CART: <code>${esc(l.dominosCartId)}</code> · Live Total: <strong>${inr2(l.liveCartGrandTotal || 0)}</strong>${cs?.subTotal != null ? ` (Sub ${inr2(cs.subTotal)}` : ''}${cs?.tax != null ? ` · Tax ${inr2(cs.tax)}` : ''}${cs?.discount ? ` · Disc -${inr2(cs.discount)}` : ''}${cs?.subTotal != null ? ')' : ''}${cs?.appliedPromo ? ` · Promo ${esc(cs.appliedPromo)}` : ''}`
                      : ''
                  }
                  ${
                    l.addressValidation
                      ? `<br/>ADDRESS: ${
                          l.addressValidation.ok
                            ? `<span style="color:#047857">✓ Verified deliverable (${esc(l.addressValidation.storeId || l.resolvedStoreId || '')}${l.addressValidation.etaMinutes ? `, ${l.addressValidation.etaMinutes} min` : ''})</span>`
                            : `<span style="color:#b91c1c">✗ Not deliverable: ${esc(l.addressValidation.message || 'Check address')}</span>`
                        }`
                      : ''
                  }
                  ${cs?.storeBindWarning ? `<br/><span style="color:#b45309">Store bind note: ${esc(cs.storeBindWarning)}</span>` : ''}
                  ${l.cartError ? `<br/><span style="color:#b91c1c">Cart error: ${esc(l.cartError)}</span>` : ''}
                </div>
                ${l.dominosOrderId ? `<div>Domino's ID: <code>#${esc(l.dominosOrderId)}</code></div>` : ''}
                ${l.riderPhone ? `<div class="rider-card"><span>${esc(l.riderName || 'Rider')}</span><span>${esc(l.riderPhone)}</span></div>` : ''}
                <div class="btn-row mt-8">
                  <button class="btn btn-cobalt btn-sm" data-build-cart-order="${esc(o.id)}" data-build-cart-leg="${esc(l.id)}" type="button" ${canMutate ? '' : 'disabled'}>Build Cart Only</button>
                  <button class="btn btn-outline btn-sm" data-retry-order="${esc(o.id)}" data-retry-leg="${esc(l.id)}" type="button" ${canMutate ? '' : 'disabled'}>Retry w/ Fresh Session</button>
                </div>
                ${
                  canMutate && (l.dominosCartId || l.awaitingManualGiftCard) && availGcs.length
                    ? `<div class="addr-editor mt-8" style="padding:10px">
                        <small class="muted"><strong>Manual Gift Card Apply</strong> (no HAR URL needed)</small>
                        <div class="inline-row mt-8" style="flex-wrap:wrap">
                          <select data-mgc-card="${esc(l.id)}" style="min-width:140px">${gcOpts}</select>
                          <input data-mgc-amt="${esc(l.id)}" type="number" min="1" step="0.01" placeholder="Amt ₹" value="${esc(Math.min(Number(l.liveCartGrandTotal || availGcs[0].balance), availGcs[0].balance))}" style="width:92px" />
                          <select data-mgc-mode="${esc(l.id)}" title="Remainder payment mode">
                            <option value="UPI">Rem: UPI</option>
                            <option value="CASH">Rem: CASH/COD</option>
                            <option value="WALLET_ONLY">Full: Wallet/GC</option>
                          </select>
                        </div>
                        <div class="btn-row mt-8">
                          <button class="btn btn-outline btn-sm" data-mgc-copy="${esc(l.id)}" type="button">Copy Card/PIN</button>
                          <button class="btn btn-outline btn-sm" data-mgc-save="${esc(l.id)}" data-mgc-order="${esc(o.id)}" type="button">Record GC</button>
                          <button class="btn btn-emerald btn-sm" data-mgc-place="${esc(l.id)}" data-mgc-order="${esc(o.id)}" type="button">Apply GC &amp; Place</button>
                        </div>
                      </div>`
                    : ''
                }
              </div>`;
              })
              .join('')}
          </div>
        </div>`;
        })
        .join('');

      $('adminOrdersList')
        .querySelectorAll('[data-confirm-order]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            try {
              await api(`/api/admin/orders/${b.dataset.confirmOrder}/confirm-and-process`, { method: 'POST', body: {} });
              toast('Payment confirmed — dispatched to live engine!', 'success');
              loadAdminOrders();
              loadAdminOverview();
            } catch (err) {
              toast(err.message, 'error');
            }
          })
        );
      $('adminOrdersList')
        .querySelectorAll('[data-sync-track]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            try {
              b.disabled = true;
              const r = await api(`/api/admin/orders/${b.dataset.syncTrack}/sync-tracking`, { method: 'POST' });
              const okCount = (r.results || []).filter((x) => x.ok).length;
              toast(`Tracking synced (${okCount}/${(r.results || []).length} leg(s) ok).`, okCount ? 'success' : 'info');
              loadAdminOrders();
            } catch (err) {
              toast(err.message, 'error');
            } finally {
              b.disabled = false;
            }
          })
        );
      $('adminOrdersList')
        .querySelectorAll('[data-pause-order]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            try {
              await api(`/api/admin/orders/${b.dataset.pauseOrder}/pause`, { method: 'POST' });
              toast('Pause requested.');
            } catch (err) {
              toast(err.message, 'error');
            }
          })
        );
      $('adminOrdersList')
        .querySelectorAll('[data-build-cart-leg]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            try {
              b.disabled = true;
              const r = await api(`/api/admin/orders/${b.dataset.buildCartOrder}/legs/${b.dataset.buildCartLeg}/build-cart`, {
                method: 'POST',
                body: { applyDefaultPromo: false }
              });
              toast(
                r.ok
                  ? `Live cart built! ID: ${r.cartSummary?.cartId || 'ok'} · ₹${r.cartSummary?.grandTotal || 0}`
                  : r.error || 'Cart build failed.',
                r.ok ? 'success' : 'error'
              );
              loadAdminOrders();
            } catch (err) {
              toast(err.message, 'error');
              loadAdminOrders();
            } finally {
              b.disabled = false;
            }
          })
        );
      $('adminOrdersList')
        .querySelectorAll('[data-mgc-copy]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            const lid = b.dataset.mgcCopy;
            const sel = document.querySelector(`[data-mgc-card="${lid}"]`);
            if (!sel?.value) return;
            try {
              const r = await api(`/api/admin/gift-cards/${sel.value}/reveal-pin`);
              const txt = `Card: ${r.code}${r.pin ? ` | PIN: ${r.pin}` : ''} | Bal: ₹${r.balance}`;
              if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(txt);
              toast('Card number & PIN copied to clipboard.', 'success');
            } catch (err) {
              toast(err.message, 'error');
            }
          })
        );
      const handleManualGc = async (btn, placeRemaining) => {
        const lid = placeRemaining ? btn.dataset.mgcPlace : btn.dataset.mgcSave;
        const oid = btn.dataset.mgcOrder;
        const giftCardId = document.querySelector(`[data-mgc-card="${lid}"]`)?.value || '';
        const appliedAmount = Number(document.querySelector(`[data-mgc-amt="${lid}"]`)?.value || 0);
        const paymentMode = document.querySelector(`[data-mgc-mode="${lid}"]`)?.value || 'UPI';
        if (!giftCardId || appliedAmount <= 0) return toast('Select a card and enter applied amount > ₹0.', 'error');
        try {
          btn.disabled = true;
          const r = await api(`/api/admin/orders/${oid}/legs/${lid}/apply-gift-card-manual`, {
            method: 'POST',
            body: { giftCardId, appliedAmount, placeRemaining, paymentMode }
          });
          toast(
            r.placed ? `Gift card recorded & order placed (#${r.dominosOrderId})!` : 'Manual gift card recorded on leg.',
            'success'
          );
          loadAdminOrders();
          loadAdminGiftCards();
        } catch (err) {
          toast(err.message, 'error');
        } finally {
          btn.disabled = false;
        }
      };
      $('adminOrdersList')
        .querySelectorAll('[data-mgc-save]')
        .forEach((b) => b.addEventListener('click', () => handleManualGc(b, false)));
      $('adminOrdersList')
        .querySelectorAll('[data-mgc-place]')
        .forEach((b) => b.addEventListener('click', () => handleManualGc(b, true)));
      $('adminOrdersList')
        .querySelectorAll('[data-retry-leg]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            try {
              await api(`/api/admin/orders/${b.dataset.retryOrder}/legs/${b.dataset.retryLeg}/retry`, {
                method: 'POST',
                body: {}
              });
              toast('Leg retried with fresh session.', 'success');
              loadAdminOrders();
            } catch (err) {
              toast(err.message, 'error');
            }
          })
        );
      $('adminOrdersList')
        .querySelectorAll('[data-push-rider]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            try {
              const oid = b.dataset.pushRider;
              const riderName = document.querySelector(`[data-rider-name="${oid}"]`).value.trim();
              const riderPhone = document.querySelector(`[data-rider-phone="${oid}"]`).value.trim();
              if (!riderPhone) return toast('Enter the rider phone number before pushing.', 'error');
              await api(`/api/admin/orders/${oid}/tracking`, {
                method: 'PATCH',
                body: { status: 'OUT_FOR_DELIVERY', riderName, riderPhone }
              });
              toast('Live rider update pushed to customer!', 'success');
              loadAdminOrders();
            } catch (err) {
              toast(err.message, 'error');
            }
          })
        );
      $('adminOrdersList')
        .querySelectorAll('[data-cancel-order]')
        .forEach((b) =>
          b.addEventListener('click', () => {
            $('cancelOrderId').value = b.dataset.cancelOrder;
            $('cancelReasonInput').value = "Cancelled by Domino's store";
            $('cancelRefundCheck').checked = true;
            openModal('cancelOrderModal');
          })
        );
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function getFilteredMcpTools() {
    const cat = state.mcpCatFilter || 'All';
    const q = (state.mcpSearch || '').trim().toLowerCase();
    return (state.mcpTools || []).filter((t) => {
      if (cat !== 'All' && String(t.category || 'Live MCP') !== cat) return false;
      if (q) {
        const hay = `${t.name} ${t.category || ''} ${t.description || ''} ${t.safety || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function renderMcpCategories() {
    const el = $('mcpCatFilters');
    if (!el) return;
    const cats = ['All', ...new Set((state.mcpTools || []).map((t) => String(t.category || 'Live MCP')))];
    if (!cats.includes(state.mcpCatFilter)) state.mcpCatFilter = 'All';
    el.innerHTML = cats
      .map((c) => {
        const count = c === 'All' ? state.mcpTools.length : state.mcpTools.filter((t) => String(t.category || 'Live MCP') === c).length;
        return `<button class="mcp-cat-chip ${state.mcpCatFilter === c ? 'active' : ''}" data-mcp-cat="${esc(c)}" type="button">${esc(c)} (${count})</button>`;
      })
      .join('');
    el.querySelectorAll('[data-mcp-cat]').forEach((b) =>
      b.addEventListener('click', () => {
        state.mcpCatFilter = b.dataset.mcpCat;
        renderMcpCategories();
        renderMcpToolList(false);
      })
    );
  }

  function renderRunnerMeta(toolObj) {
    const banner = $('runnerMetaBanner');
    const schemaBox = $('runnerSchemaBox');
    if (banner) {
      if (!toolObj) {
        banner.classList.add('hidden');
        banner.innerHTML = '';
      } else {
        const safetyClass = toolObj.safety === 'destructive' ? 'b-red' : toolObj.safety === 'read-only' ? 'b-green' : 'b-amber';
        const topReq = Array.isArray(toolObj.inputSchema?.required) ? toolObj.inputSchema.required : [];
        const nestedReq = Array.isArray(toolObj.inputSchema?.properties?.request?.required)
          ? toolObj.inputSchema.properties.request.required.map((k) => `request.${k}`)
          : [];
        const allReq = [...topReq, ...nestedReq];
        const dtoHint = toolObj.inputSchema?.properties?.request ? 'DTO wrapper: request.{...}' : '';
        banner.className = `mcp-meta-banner${toolObj.safety === 'destructive' ? ' destructive' : ''}`;
        banner.innerHTML = `
          <div class="mcp-meta-top">
            <span class="badge ${safetyClass}">${esc(toolObj.safety || 'mutating')}</span>
            <span class="badge b-blue">${esc(toolObj.category || 'Live MCP')}</span>
            ${toolObj.requiresSession ? '<span class="badge b-dark">Session Required</span>' : '<span class="badge b-green">No Session Needed</span>'}
            ${toolObj.fromLiveServer ? '<span class="badge b-auto">Live Schema</span>' : ''}
          </div>
          ${toolObj.description ? `<div class="mcp-meta-desc">${esc(toolObj.description)}</div>` : ''}
          ${(allReq.length || dtoHint) ? `<div class="mcp-meta-req">${allReq.length ? `Required: ${esc(allReq.join(', '))}` : ''}${allReq.length && dtoHint ? ' · ' : ''}${esc(dtoHint)}</div>` : ''}
        `;
      }
    }
    if (schemaBox) {
      if (toolObj?.inputSchema) {
        schemaBox.textContent = JSON.stringify(toolObj.inputSchema, null, 2);
        schemaBox.classList.remove('hidden');
      } else {
        schemaBox.textContent = '';
        schemaBox.classList.add('hidden');
      }
    }
  }

  function renderMcpToolList(preserveArgs = true) {
    const sel = $('runnerToolSelect');
    if (!sel) return;
    const prevTool = sel.value;
    const prevArgs = $('runnerArgsInput')?.value || '{}';
    const filtered = getFilteredMcpTools();
    if (!filtered.length) {
      sel.innerHTML = '<option value="">No tools match filter</option>';
      renderRunnerMeta(null);
      return;
    }
    sel.innerHTML = filtered
      .map((t) => `<option value="${esc(t.name)}">${esc(t.name)} [${esc(t.safety)}]</option>`)
      .join('');
    if (prevTool && filtered.some((t) => t.name === prevTool)) {
      sel.value = prevTool;
      if (preserveArgs && $('runnerArgsInput')) $('runnerArgsInput').value = prevArgs;
    } else {
      sel.value = filtered[0].name;
      if ($('runnerArgsInput')) $('runnerArgsInput').value = JSON.stringify(filtered[0].sampleArgs || {}, null, 2);
    }
    const activeToolObj = state.mcpTools.find((t) => t.name === sel.value);
    renderRunnerMeta(activeToolObj || null);
  }

  async function loadAdminConnections() {
    try {
      const data = await api('/api/admin/connections');
      const s = data.settings;
      state.lastSettings = s;
      state.proxyEnabled = Boolean(s.proxyEnabled && s.proxyConfigured);
      state.proxyConfigured = Boolean(s.proxyConfigured);

      const pill = $('otpProxyStatusPill');
      if (pill && !String(pill.textContent || '').startsWith('Exit:')) {
        pill.className = state.proxyEnabled ? 'pill-tag cobalt' : 'pill-tag';
        pill.textContent = state.proxyEnabled ? 'Proxy Enabled' : 'Direct Mode (No Proxy)';
      }
      refreshEgressPill();
      if (data.speed) renderSpeedTelemetry(data.speed, data.tuning);

      $('cfgMcpEndpoint').value = s.mcpEndpoint || '';
      $('cfgProxyUrl').value = s.proxyUrlPreview || '';
      $('cfgProxyEnabled').checked = Boolean(s.proxyEnabled);
      $('cfgSplitItems').checked = s.bulkDefaults.splitPerItemOrCombo !== false;
      $('cfgSessionStrategy').value = s.bulkDefaults.sessionStrategy || 'least_used';
      $('cfgBulkConc').value = s.bulkDefaults.concurrency;
      $('cfgUserRpm').value = s.rateLimits.userPerMinute;
      $('cfgGlobalRpm').value = s.rateLimits.globalPerMinute;
      $('cfgDailyReqs').value = s.rateLimits.dailyProxyRequests;
      $('cfgDailyMB').value = s.rateLimits.dailyProxyMB;
      $('cfgBulkDelay').value = s.bulkDefaults.delayMs;
      $('cfgSupMsgs').value = s.rateLimits.supportMsgsPerMinute;
      $('cfgGcBalUrl').value = s.webAdapters.giftCardBalanceUrl || '';
      $('cfgGcApplyUrl').value = s.webAdapters.giftCardApplyUrl || '';
      $('cfgLogoutUrl').value = s.webAdapters.logoutUrl || '';
      if ($('cfgGcMethod')) $('cfgGcMethod').value = s.webAdapters.giftCardMethod || 'POST';
      if ($('cfgGcHeadersJson')) $('cfgGcHeadersJson').value = s.webAdapters.giftCardHeadersJson || '{}';

      state.mcpTools = data.mcpTools || [];
      if ($('mcpCardTitle')) {
        $('mcpCardTitle').textContent = `Live Domino's MCP Tools (${state.mcpTools.length})`;
      }
      if ($('liveSchemaPill')) {
        $('liveSchemaPill').className = data.liveSchemaLoaded ? 'pill-tag cobalt' : 'pill-tag';
        $('liveSchemaPill').textContent = data.liveSchemaLoaded ? `${state.mcpTools.length} live schemas` : 'Static spec (click Test Live MCP)';
      }
      renderMcpCategories();
      renderMcpToolList(true);
      if (data.lastProbe) {
        $('probeResultBox').textContent = `[${data.lastProbe.mode}] ${data.lastProbe.message} (${data.lastProbe.latencyMs}ms)`;
      }
      if (Array.isArray(data.mcpDebugLog) && data.mcpDebugLog.length && $('runnerOutput').textContent === 'Ready...') {
        $('runnerOutput').textContent = JSON.stringify(data.mcpDebugLog.slice(0, 5), null, 2);
      }

      $('adminProxyLogsBody').innerHTML = (data.logs || []).length
        ? data.logs
            .map(
              (l) => `<tr>
                <td>${fmtTime(l.at)}</td>
                <td><code>${esc(l.userId)}</code></td>
                <td><code>${esc(l.endpoint)}</code></td>
                <td>${l.blocked ? `<span class="badge b-red">${esc(l.status || 'ERR')}</span>` : `<span class="badge b-green">${esc(l.status)}</span>`}</td>
                <td>${((l.bytes || 0) / 1024).toFixed(1)} KB</td>
                <td>${l.latencyMs} ms</td>
                <td>${l.viaProxy ? 'Proxy' : 'Direct'}</td>
                <td class="muted small">${esc(l.note || '')}</td>
              </tr>`
            )
            .join('')
        : '<tr><td colspan="8" class="muted">No proxy/MCP requests logged yet.</td></tr>';
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function loadAdminMenuAudit() {
    try {
      const data = await api('/api/admin/menu/status');
      const stores = data.stores || [];
      $('adminMenuAuditBox').innerHTML = stores.length
        ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Store</th><th>Source</th><th>Available</th><th>Categories</th><th>Images Cached</th><th>Assigned Session</th><th>Auto-Removed</th><th>Synced</th></tr></thead><tbody>${stores
            .map(
              (s) => `<tr>
                <td><strong>${esc(s.storeName || s.storeId)}</strong></td>
                <td>${statusBadge(s.source)}</td>
                <td>${s.availableCount}</td>
                <td>${s.categoriesCount ?? '—'}</td>
                <td>${s.capturedImagesCount ?? '—'}</td>
                <td>${s.assignedSessionLabel ? `<span class="acc-meta-pill user-pin">${esc(s.assignedSessionLabel)}</span>` : '<span class="muted">—</span>'}</td>
                <td>${(s.removedUnavailable || []).map((r) => esc(r.name)).join(', ') || 'None'}</td>
                <td>${fmtTime(s.syncedAt)}</td>
              </tr>`
            )
            .join('')}</tbody></table></div><p class="mt-8">Total cached product images on disk: <strong>${(data.capturedImages || []).length}</strong></p>`
        : 'No stores synced yet.';
    } catch {
      // ignore
    }
  }

  async function loadAdminPromos() {
    try {
      const data = await api('/api/admin/promos');
      const promos = data.promos || [];
      $('adminPromosBody').innerHTML = promos.length
        ? promos
            .map(
              (p) => `<tr>
                <td><code>${esc(p.code)}</code><div class="muted small">${esc(p.description)}</div></td>
                <td><span class="badge b-blue">${esc(p.category)}</span></td>
                <td>${inr(p.minCartValue)}</td>
                <td>${p.discountType === 'percent' ? `${p.discountValue}% (cap ${inr(p.maxDiscount)})` : inr(p.discountValue)}</td>
                <td>${p.usesCount}/${p.maxUses}</td>
                <td>${statusBadge(p.active ? 'ACTIVE' : 'PAUSED')}</td>
                <td><div class="btn-row">
                  <button class="btn btn-outline btn-sm" data-prm-toggle="${esc(p.id)}" data-prm-active="${p.active ? '0' : '1'}" type="button">${p.active ? 'Pause' : 'Enable'}</button>
                  <button class="btn btn-danger btn-sm" data-prm-del="${esc(p.id)}" type="button">&times;</button>
                </div></td>
              </tr>`
            )
            .join('')
        : '<tr><td colspan="7" class="muted">No hidden promo rules configured yet.</td></tr>';
      $('adminPromosBody')
        .querySelectorAll('[data-prm-toggle]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            try {
              await api(`/api/admin/promos/${b.dataset.prmToggle}`, {
                method: 'PATCH',
                body: { active: b.dataset.prmActive === '1' }
              });
              loadAdminPromos();
            } catch (err) {
              toast(err.message, 'error');
            }
          })
        );
      $('adminPromosBody')
        .querySelectorAll('[data-prm-del]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            try {
              await api(`/api/admin/promos/${b.dataset.prmDel}`, { method: 'DELETE' });
              loadAdminPromos();
            } catch (err) {
              toast(err.message, 'error');
            }
          })
        );
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function loadAdminGiftCards() {
    try {
      const data = await api('/api/admin/gift-cards');
      const cards = data.giftCards || [];
      $('adminGcBody').innerHTML = cards.length
        ? cards
            .map(
              (g) => `<tr>
                <td><code>${esc(g.code)}</code></td>
                <td><code>${esc(g.pinMasked || '—')}</code></td>
                <td><strong>${inr(g.balance)}</strong> / ${inr(g.initialValue)}</td>
                <td>${statusBadge(g.status)}</td>
                <td>${esc(g.assignedOrderId || '—')}</td>
                <td>${esc(g.expiresAt)}</td>
                <td><div class="btn-row">
                  <button class="btn btn-outline btn-sm" data-gc-copy="${esc(g.id)}" type="button">Copy PIN</button>
                  <button class="btn btn-outline btn-sm" data-gc-check="${esc(g.id)}" type="button">Check</button>
                  <button class="btn btn-danger btn-sm" data-gc-del="${esc(g.id)}" type="button">&times;</button>
                </div></td>
              </tr>`
            )
            .join('')
        : '<tr><td colspan="7" class="muted">No gift cards added yet.</td></tr>';
      $('adminGcBody')
        .querySelectorAll('[data-gc-copy]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            try {
              const r = await api(`/api/admin/gift-cards/${b.dataset.gcCopy}/reveal-pin`);
              const txt = `Card: ${r.code}${r.pin ? ` | PIN: ${r.pin}` : ''} | Bal: ₹${r.balance}`;
              if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(txt);
              toast('Card & PIN copied.', 'success');
            } catch (err) {
              toast(err.message, 'error');
            }
          })
        );
      $('adminGcBody')
        .querySelectorAll('[data-gc-check]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            try {
              const r = await api(`/api/admin/gift-cards/${b.dataset.gcCheck}/check-balance`, { method: 'POST' });
              toast(r.message || `Status: ${r.status}`, r.ok ? 'success' : 'error');
              loadAdminGiftCards();
            } catch (err) {
              toast(err.message, 'error');
            }
          })
        );
      $('adminGcBody')
        .querySelectorAll('[data-gc-del]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            try {
              await api(`/api/admin/gift-cards/${b.dataset.gcDel}`, { method: 'DELETE' });
              loadAdminGiftCards();
            } catch (err) {
              toast(err.message, 'error');
            }
          })
        );
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function loadAdminWallets() {
    try {
      const data = await api('/api/admin/wallet-requests');
      $('adminUpiIdInput').value = data.upiId || '';
      $('adminUpiNameInput').value = data.upiName || '';
      const reqs = data.requests || [];
      $('adminWalletReqBody').innerHTML = reqs.length
        ? reqs
            .map(
              (r) => `<tr>
                <td><strong>${esc(r.userName)}</strong><div class="muted small">${esc(r.userEmail)}</div></td>
                <td>${esc(r.purpose)}</td>
                <td><strong>${inr2(r.amount)}</strong></td>
                <td><code>${esc(r.utr || '—')}</code> ${r.proofUrl ? `<a href="${esc(r.proofUrl)}" target="_blank" rel="noopener">Proof</a>` : ''}</td>
                <td>${statusBadge(r.status)}</td>
                <td>${
                  r.status === 'pending'
                    ? `<div class="btn-row"><button class="btn btn-emerald btn-sm" data-wr-act="approve" data-wr-id="${esc(r.id)}" type="button">Approve</button><button class="btn btn-danger btn-sm" data-wr-act="reject" data-wr-id="${esc(r.id)}" type="button">Reject</button></div>`
                    : '—'
                }</td>
              </tr>`
            )
            .join('')
        : '<tr><td colspan="6" class="muted">No pending payment requests.</td></tr>';
      $('adminWalletReqBody')
        .querySelectorAll('[data-wr-act]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            try {
              await api(`/api/admin/wallet-requests/${b.dataset.wrId}/decision`, {
                method: 'POST',
                body: { action: b.dataset.wrAct, autoDispatch: true }
              });
              toast(`Request ${b.dataset.wrAct}d!`, 'success');
              loadAdminWallets();
              loadAdminOverview();
            } catch (err) {
              toast(err.message, 'error');
            }
          })
        );
      $('adminUsersBody').innerHTML = (data.users || [])
        .map(
          (u) => `<tr>
            <td><strong>${esc(u.name)}</strong></td>
            <td>${esc(u.email)}</td>
            <td><span class="badge b-dark">${esc(u.role)}</span></td>
            <td><strong>${inr2(u.walletBalance)}</strong></td>
            <td><button class="btn btn-outline btn-sm" data-u-adj="${esc(u.id)}" data-u-name="${esc(u.name)} (${esc(u.email)})" type="button">+/- Adjust</button></td>
          </tr>`
        )
        .join('');
      $('adminUsersBody')
        .querySelectorAll('[data-u-adj]')
        .forEach((b) =>
          b.addEventListener('click', () => {
            $('walAdjUserId').value = b.dataset.uAdj;
            $('walAdjUserLabel').textContent = b.dataset.uName || '';
            $('walAdjAmount').value = '';
            $('walAdjNote').value = 'Admin adjustment';
            openModal('walletAdjustModal');
          })
        );
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  // ---------- Event Bindings ----------
  function bindEvents() {
    document.querySelectorAll('.nav-pill, .mob-btn').forEach((t) =>
      t.addEventListener('click', () => switchView(t.dataset.view))
    );
    document.querySelectorAll('.aside-btn').forEach((b) =>
      b.addEventListener('click', () => switchAdminTab(b.dataset.atab))
    );
    document.querySelectorAll('.x-btn').forEach((b) =>
      b.addEventListener('click', () => closeModal(b.dataset.close))
    );
    document.querySelectorAll('.modal-bg').forEach((bd) =>
      bd.addEventListener('click', (e) => {
        if (e.target === bd) bd.classList.add('hidden');
      })
    );
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        document.querySelectorAll('.modal-bg:not(.hidden)').forEach((m) => m.classList.add('hidden'));
      }
    });

    $('brandBtn').addEventListener('click', () => switchView('menu'));
    $('locationPill').addEventListener('click', () => openModal('locationModal'));

    $('useGpsBtn').addEventListener('click', requestGpsLocation);
    $('modalGpsBtn').addEventListener('click', () => {
      closeModal('locationModal');
      requestGpsLocation();
    });

    const wireLocationSearch = (inputId, menuId, goBtnId, closeOnPick) => {
      let pickedPlace = null;
      const inp = $(inputId);
      const goBtn = $(goBtnId);
      if (!inp) return;
      attachAutocomplete(inputId, menuId, (p) => {
        pickedPlace = p;
        if (closeOnPick) closeModal('locationModal');
        if (hasValidCoordsClient(p.lat, p.lng)) {
          resolveLocation({ lat: Number(p.lat), lng: Number(p.lng), searchQuery: p.pincode || p.name || '' });
        } else {
          resolveLocation({ searchQuery: p.pincode || p.name || inp.value.trim() });
        }
      });
      inp.addEventListener('input', () => { pickedPlace = null; });
      const submitSearch = () => {
        const q = inp.value.trim();
        $(menuId)?.classList.add('hidden');
        if (pickedPlace && (pickedPlace.name === q || pickedPlace.pincode === q) && hasValidCoordsClient(pickedPlace.lat, pickedPlace.lng)) {
          if (closeOnPick) closeModal('locationModal');
          resolveLocation({ lat: Number(pickedPlace.lat), lng: Number(pickedPlace.lng), searchQuery: pickedPlace.pincode || pickedPlace.name || q });
          return;
        }
        if (q.length < 3) {
          toast('Enter a 6-digit Indian pincode or landmark (min 3 characters).', 'info');
          return;
        }
        if (closeOnPick) closeModal('locationModal');
        resolveLocation({ searchQuery: q });
      };
      goBtn?.addEventListener('click', submitSearch);
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          submitSearch();
        }
      });
    };
    wireLocationSearch('heroLocInput', 'heroLocMenu', 'heroLocGoBtn', false);
    wireLocationSearch('modalLocInput', 'modalLocMenu', 'modalLocGoBtn', true);

    $('liveStateRetryBtn').addEventListener('click', () => {
      const p = state.lastResolvePayload;
      if (p && (hasValidCoordsClient(p.lat, p.lng) || (p.searchQuery && String(p.searchQuery).trim().length >= 3))) {
        resolveLocation(p);
      } else if (hasValidCoordsClient(state.lastGeo?.lat, state.lastGeo?.lng)) {
        resolveLocation({ lat: Number(state.lastGeo.lat), lng: Number(state.lastGeo.lng) });
      } else {
        requestGpsLocation();
      }
    });
    $('liveStateAdminBtn').addEventListener('click', () => {
      switchView('admin');
      switchAdminTab('accounts');
    });
    $('liveStateCopyJsonBtn')?.addEventListener('click', async () => {
      const txt = $('liveStateDebugBox')?.textContent || '';
      if (!txt) return;
      try {
        await navigator.clipboard.writeText(txt);
        toast('Store debug JSON copied!', 'success');
      } catch {
        toast('Long-press inside the black box to copy.', 'info');
      }
    });
    async function runQuickProxyOptIn(mode) {
      const box = $('quickProxyResult');
      box.classList.remove('hidden');
      box.textContent = mode === 'direct' ? 'Switching to direct IP & testing Domino\'s MCP...' : 'Applying proxy IP & testing Domino\'s MCP...';
      try {
        const proxyUrl = $('quickProxyUrlInput').value.trim();
        const r = await api('/api/admin/proxy/quick-opt-in', {
          method: 'POST',
          body: mode === 'direct' ? { mode: 'direct' } : { mode: 'proxy', proxyUrl }
        });
        const exitStr = r.egress ? `${r.egress.country || '?'} (${r.egress.ip || '—'} · ${r.egress.viaProxy ? 'Proxy' : 'Direct'})` : r.egressError || 'unknown';
        const p = r.probe || {};
        box.textContent = `Exit: ${exitStr} | MCP: [${p.mode}] ${p.message} (${p.latencyMs || 0}ms)`;
        toast(p.ok ? 'Domino\'s MCP connected live!' : p.message || 'Probe finished.', p.ok ? 'success' : 'error');
        refreshEgressPill(true);
        if (p.ok && state.lastResolvePayload) resolveLocation(state.lastResolvePayload, true);
      } catch (err) {
        box.textContent = `ERROR: ${err.message}`;
        toast(err.message, 'error');
      }
    }
    $('quickProxyApplyBtn').addEventListener('click', () => runQuickProxyOptIn('proxy'));
    $('quickProxyDirectBtn').addEventListener('click', () => runQuickProxyOptIn('direct'));
    $('unservRetryBtn').addEventListener('click', requestGpsLocation);

    $('vegOnlyBtn').addEventListener('click', () => {
      state.vegOnly = !state.vegOnly;
      $('vegOnlyBtn').classList.toggle('active', state.vegOnly);
      renderStoreAndMenu();
    });
    $('discountedOnlyBtn')?.addEventListener('click', () => {
      state.priceFilter = state.priceFilter === 'discounted' ? 'all' : 'discounted';
      renderStoreAndMenu();
    });
    $('regularOnlyBtn')?.addEventListener('click', () => {
      state.priceFilter = state.priceFilter === 'regular' ? 'all' : 'regular';
      renderStoreAndMenu();
    });
    $('menuSortSelect')?.addEventListener('change', (e) => {
      state.sortBy = e.target.value || 'default';
      renderStoreAndMenu();
    });
    $('menuSearchInput').addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      renderStoreAndMenu();
    });

    $('custSizeSelect').addEventListener('change', updateCustomizerPrice);
    $('custCrustSelect').addEventListener('change', updateCustomizerPrice);
    $('custQtyInput').addEventListener('input', updateCustomizerPrice);
    $('custQtyDec')?.addEventListener('click', () => {
      const next = Math.max(1, Number($('custQtyInput').value || 1) - 1);
      $('custQtyInput').value = String(next);
      updateCustomizerPrice();
    });
    $('custQtyInc')?.addEventListener('click', () => {
      const next = Math.min(20, Number($('custQtyInput').value || 1) + 1);
      $('custQtyInput').value = String(next);
      updateCustomizerPrice();
    });
    $('custAddBtn').addEventListener('click', addCustomizedItemToCart);

    $('openCartBtn').addEventListener('click', () => {
      state.bulkDraftLegs = null;
      renderCheckoutModal();
      openModal('checkoutModal');
    });
    $('floatingCartBar')?.addEventListener('click', () => {
      state.bulkDraftLegs = null;
      renderCheckoutModal();
      openModal('checkoutModal');
    });
    $('syncRefreshBtn')?.addEventListener('click', async () => {
      const btn = $('syncRefreshBtn');
      const orig = btn.textContent;
      btn.disabled = true;
      btn.textContent = 'Refreshing…';
      try {
        if (state.lastResolvePayload) {
          await resolveLocation(state.lastResolvePayload, true);
        } else if (hasValidCoordsClient(state.lastGeo?.lat, state.lastGeo?.lng)) {
          await resolveLocation({ lat: Number(state.lastGeo.lat), lng: Number(state.lastGeo.lng) }, true);
        } else if (state.store?.storeId) {
          const data = await api(`/api/menu?storeId=${encodeURIComponent(state.store.storeId)}&refresh=1`);
          state.menu = data.menu;
          if (data.store) state.store = data.store;
          if (state.menu) reconcileCartWithLiveMenu(state.menu);
          renderStoreAndMenu();
          const cnt = (data.menu?.items || []).length;
          toast(cnt ? `Live menu & prices synced (${cnt} items).` : 'No live items returned yet.', cnt ? 'success' : 'error');
        } else {
          requestGpsLocation();
        }
      } catch (err) {
        toast(err.message || 'Could not refresh live prices right now.', 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = orig;
      }
    });
    $('clearBulkDraftBtn').addEventListener('click', () => {
      state.bulkDraftLegs = null;
      renderCheckoutModal();
    });
    $('placeOrderSubmitBtn').addEventListener('click', submitOrder);

    // Wallet
    $('copyUpiBtn').addEventListener('click', async () => {
      if (!state.upiId) return toast('No merchant UPI ID configured yet.', 'info');
      try {
        await navigator.clipboard.writeText(state.upiId);
        toast(`Copied UPI ID: ${state.upiId}`, 'success');
      } catch {
        toast(`UPI ID: ${state.upiId}`, 'info');
      }
    });
    document.querySelectorAll('.amt-pill[data-amt]').forEach((b) =>
      b.addEventListener('click', () => {
        $('depositAmountInput').value = b.dataset.amt;
      })
    );
    $('generateWalletQrBtn').addEventListener('click', generateWalletQr);
    $('walletProofForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const utr = $('depositUtrInput').value.trim();
      const file = $('depositProofInput').files[0];
      if (!utr && !file) return toast('Enter your UPI UTR reference or attach a screenshot.', 'error');
      const fd = new FormData();
      fd.append('amount', $('depositAmountInput').value);
      fd.append('utr', utr);
      if (file) fd.append('proof', file);
      try {
        await api('/api/wallet/deposit', { method: 'POST', body: fd });
        toast('Deposit submitted for approval!', 'success');
        $('walletQrBox').classList.add('hidden');
        $('walletProofForm').reset();
        loadWallet();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // Track
    $('refreshOrdersBtn').addEventListener('click', async () => {
      const btn = $('refreshOrdersBtn');
      const orig = btn.textContent;
      btn.disabled = true;
      btn.textContent = 'Syncing…';
      try {
        await loadUserOrders({ triggerLiveSync: true });
        state.ordersPollCountdown = 15;
      } finally {
        btn.disabled = false;
        btn.textContent = orig;
      }
    });
    $('checkoutNewAddrBtn')?.addEventListener('click', () => {
      state.selectedCheckoutAddrId = '';
      $('addrHouse').value = '';
      $('addrLandmark').value = '';
      if ($('saveNewAddrCheck')) $('saveNewAddrCheck').checked = true;
      syncTypePills('checkoutAddrTypePills', 'addrType', 'Home');
      clearFieldErrors(['addrHouse', 'addrLandmark']);
      renderCheckoutSavedAddresses();
      updateAddressPreview('checkout');
      $('addrHouse').focus();
      toast('Enter your new delivery address.', 'info');
    });

    // Profile, My Addresses Book & Checkout Address Formatting/Validation (Required-Only)
    const profAddrIdMap = {
      houseNo: 'profHouse',
      landmark: 'profLandmark',
      receiverName: 'profRecName',
      receiverPhone: 'profRecPhone'
    };

    $('profileNameForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.user) return openModal('authModal');
      const name = cleanAddrText($('profName').value, 80);
      const phone = normIndianPhone($('profPhone').value);
      $('profName').value = name;
      $('profPhone').value = phone;
      if (!name || name.length < 2) { $('profName').focus(); return toast('Enter your full name (at least 2 characters).', 'error'); }
      if (phone && !/^[6-9]\d{9}$/.test(phone)) { $('profPhone').focus(); return toast('Enter a valid 10-digit Indian mobile number (starts with 6–9).', 'error'); }
      try {
        const r = await api('/api/profile', {
          method: 'PUT',
          body: { name, savedReceiver: { name, phone } }
        });
        if (r.user) {
          state.user = r.user;
          if ($('profileDisplayName')) $('profileDisplayName').textContent = r.user.name || 'Your Account';
          if ($('profileAvatar')) $('profileAvatar').textContent = String(r.user.name || r.user.email || 'S').charAt(0).toUpperCase();
          renderAuthUI();
        }
        toast('Profile saved!', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // Address Type pill groups (Home / Work / Other)
    const bindTypePills = (pillsId, selectId, mode) => {
      const container = $(pillsId);
      if (!container) return;
      container.querySelectorAll('.type-pill').forEach((btn) => {
        btn.addEventListener('click', () => {
          syncTypePills(pillsId, selectId, btn.dataset.typeVal);
          updateAddressPreview(mode);
        });
      });
    };
    bindTypePills('profAddrTypePills', 'profAddrType', 'profile');
    bindTypePills('checkoutAddrTypePills', 'addrType', 'checkout');

    // Someone-else toggles
    $('profForSomeoneElse')?.addEventListener('change', () => {
      updateSomeoneElseUI('profile');
      updateAddressPreview('profile');
      clearFieldErrors(['profRecName', 'profRecPhone']);
    });
    $('recSomeoneElse')?.addEventListener('change', () => {
      updateSomeoneElseUI('checkout');
      updateAddressPreview('checkout');
      clearFieldErrors(['recName', 'recPhone']);
    });

    // Live Indian phone sanitizers across customer & admin inputs
    ['profPhone', 'profRecPhone', 'recPhone', 'otpOnbPhone', 'accPhone'].forEach((id) => {
      $(id)?.addEventListener('input', () => {
        const cleaned = normIndianPhone($(id).value);
        if ($(id).value !== cleaned) $(id).value = cleaned;
        setFieldError(id, '');
      });
    });
    ['profHouse', 'profLandmark', 'profRecName', 'profRecPhone'].forEach((id) => {
      $(id)?.addEventListener('input', () => {
        setFieldError(id, '');
        updateAddressPreview('profile');
      });
    });
    ['addrHouse', 'addrLandmark', 'recName', 'recPhone'].forEach((id) => {
      $(id)?.addEventListener('input', () => {
        setFieldError(id, '');
        updateAddressPreview('checkout');
      });
    });

    $('addAddressToggleBtn').addEventListener('click', () => openAddressEditor(null));
    $('addrCancelEditBtn').addEventListener('click', () => resetAddressEditor());

    $('addressEditorForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.user) return openModal('authModal');
      const editId = $('editAddrId').value.trim();
      const silentGeo = getSilentGeoFields();
      const body = {
        label: $('profAddrType').value || 'Home',
        addressType: $('profAddrType').value || 'Home',
        houseNo: cleanAddrText($('profHouse').value, 120),
        landmark: cleanAddrText($('profLandmark').value, 140),
        forSomeoneElse: $('profForSomeoneElse').checked,
        receiverName: cleanAddrText($('profRecName').value, 80),
        receiverPhone: normIndianPhone($('profRecPhone').value),
        ...silentGeo,
        isDefault: $('profAddrDefault').checked
      };
      $('profRecPhone').value = body.receiverPhone;

      const v = validateAddressFormFields(body, profAddrIdMap, { requireReceiver: false });
      if (!v.ok) return toast(v.firstError, 'error');

      try {
        $('saveAddressBtn').disabled = true;
        const r = editId
          ? await api(`/api/profile/addresses/${editId}`, { method: 'PUT', body })
          : await api('/api/profile/addresses', { method: 'POST', body });
        state.addresses = r.addresses || [];
        if (r.address?.isDefault || !state.selectedCheckoutAddrId) {
          applyAddressToCheckout(r.address || state.addresses[0], true);
        }
        resetAddressEditor();
        renderProfileAddresses();
        renderCheckoutSavedAddresses();
        toast(editId ? 'Address updated!' : 'Address saved to My Addresses!', 'success');
      } catch (err) {
        if (err.data?.field && profAddrIdMap[err.data.field]) {
          setFieldError(profAddrIdMap[err.data.field], err.message);
          $(profAddrIdMap[err.data.field])?.focus();
        }
        toast(err.message, 'error');
      } finally {
        $('saveAddressBtn').disabled = false;
      }
    });
    $('bulkItemSelect').addEventListener('change', updateProfileBulkSizes);
    $('bulkSizeSelect').addEventListener('change', updateProfileBulkEstimate);
    $('bulkQtyInput').addEventListener('input', updateProfileBulkEstimate);
    $('openBulkCheckoutBtn').addEventListener('click', startBulkCheckoutFromProfile);

    // Order QR proof
    $('orderProofForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const oid = $('orderProofOrderId').value;
      const utr = $('orderProofUtr').value.trim();
      const file = $('orderProofFile').files[0];
      if (!utr && !file) return toast('Enter your UPI UTR reference or attach a screenshot.', 'error');
      const fd = new FormData();
      fd.append('utr', utr);
      if (file) fd.append('proof', file);
      try {
        await api(`/api/orders/${oid}/payment-proof`, { method: 'POST', body: fd });
        closeModal('orderQrModal');
        toast('Payment submitted! Track live updates here.', 'success');
        switchView('orders');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // Auth
    $('authBtn').addEventListener('click', async () => {
      if (state.user) {
        try { await api('/api/auth/logout', { method: 'POST' }); } catch {}
        state.user = null;
        state.token = '';
        localStorage.removeItem('sdo_token');
        if (state.sse) state.sse.close();
        renderAuthUI();
        switchView('menu');
        toast('Signed out.');
      } else {
        openModal('authModal');
      }
    });
    $('customGoogleLoginForm').addEventListener('submit', (e) => {
      e.preventDefault();
      doGoogleLogin($('loginEmailInput').value.trim(), $('loginNameInput').value.trim());
    });

    // Support Chat
    $('newThreadBtn').addEventListener('click', () => {
      state.activeThreadId = null;
      renderChatMessages(null, 'userChatMessages', 'supportThreadTitle');
    });
    $('userAttachImgBtn').addEventListener('click', () => $('userChatImage').click());
    $('userChatImage').addEventListener('change', () => {
      const f = $('userChatImage').files[0];
      $('userChatImgPreview').textContent = f ? `Attached: ${f.name}` : '';
      $('userChatImgPreview').classList.toggle('hidden', !f);
    });
    $('userChatForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.user) return openModal('authModal');
      const fd = new FormData();
      if (state.activeThreadId) fd.append('threadId', state.activeThreadId);
      fd.append('text', $('userChatInput').value.trim());
      fd.append('asAdmin', 'false');
      if ($('userChatImage').files[0]) fd.append('image', $('userChatImage').files[0]);
      try {
        const res = await api('/api/support/messages', { method: 'POST', body: fd });
        state.activeThreadId = res.thread.id;
        $('userChatInput').value = '';
        $('userChatImage').value = '';
        $('userChatImgPreview').classList.add('hidden');
        loadSupportThreads(false);
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // Admin actions
    $('adminRefreshAllBtn').addEventListener('click', loadAdminAll);
    $('runHealthCheckBtn').addEventListener('click', loadAdminHealthCheck);
    $('otpFixProxyBtn').addEventListener('click', () => switchAdminTab('connections'));
    $('otpRefreshEgressBtn')?.addEventListener('click', async () => {
      const btn = $('otpRefreshEgressBtn');
      btn.disabled = true;
      try {
        await refreshEgressPill(true);
        toast('Exit IP refreshed.', 'info');
      } finally {
        btn.disabled = false;
      }
    });

    function showOtpRaw(obj) {
      const el = $('otpRawResponseBox');
      const bar = $('otpRawToolbar');
      if (!el) return;
      if (!obj) {
        el.classList.add('hidden');
        bar?.classList.add('hidden');
        return;
      }
      el.textContent = JSON.stringify(obj, null, 2);
      el.classList.remove('hidden');
      bar?.classList.remove('hidden');
    }
    $('otpCopyRawBtn')?.addEventListener('click', async () => {
      const text = $('otpRawResponseBox')?.textContent || '';
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        toast('Raw JSON copied!', 'success');
      } catch {
        toast('Could not copy automatically — long-press inside the black box.', 'info');
      }
    });

    initOtpBoxes();
    $('otpOnboardSendForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      hideOtpTrace();
      showOtpRaw(null);
      let phone = $('otpOnbPhone').value.replace(/\D/g, '');
      if (phone.length === 12 && phone.startsWith('91')) phone = phone.slice(2);
      if (phone.length === 11 && phone.startsWith('0')) phone = phone.slice(1);
      if (!/^[6-9]\d{9}$/.test(phone)) {
        $('otpOnbPhone').focus();
        return toast('Enter a valid 10-digit Indian mobile number (starts with 6–9).', 'error');
      }
      try {
        $('otpOnbSendBtn').disabled = true;
        $('otpOnbSendBtn').textContent = 'Sending...';
        const r = await api('/api/admin/accounts/otp-onboard', {
          method: 'POST',
          body: {
            phone,
            category: $('otpOnbCategory').value,
            label: $('otpOnbLabel').value.trim(),
            dailyOrderCap: Number($('otpOnbCap').value || 5)
          }
        });
        $('otpOnbAccountId').value = r.account.id;
        $('otpOnbTargetPhone').textContent = `+91 ${r.account.phone}`;
        $('otpOnbHint').textContent = r.message || 'Check raw response below for Domino\'s exact reply.';
        showOtpRaw({ argsSent: r.argsSent, verifiedSent: r.verifiedSent, attempts: r.attempts, toolSchemaInfo: r.toolSchemaInfo, response: r.data });
        clearOtpBoxes();
        $('otpOnbVerifyDrawer').classList.remove('hidden');
        document.querySelector('#onboardOtpBoxes .otp-box')?.focus();
        toast(r.verifiedSent ? "Domino's confirmed OTP sent!" : "Domino's MCP responded — check raw output below.", r.verifiedSent ? 'success' : 'info');
        loadAdminAccounts();
      } catch (err) {
        const needsProxy =
          [403, 407].includes(err.status) ||
          ['CLOUDFRONT_BLOCKED', 'PROXY_AUTH_FAILED', 'INVALID_PROXY_URL', 'PROXY_UNREACHABLE'].includes(err.data?.code) ||
          String(err.message).includes('403');
        showOtpTrace(`HTTP ${err.status || 'ERR'} · ${err.message}`, needsProxy);
        if (err.data?.data || err.data?.argsSent || err.data?.attempts || err.data?.toolSchemaInfo) {
          showOtpRaw({
            argsSent: err.data.argsSent,
            error: err.message,
            attempts: err.data.attempts,
            toolSchemaInfo: err.data.toolSchemaInfo,
            response: err.data.data
          });
        }
        toast(err.message, 'error');
        loadAdminAccounts();
      } finally {
        $('otpOnbSendBtn').disabled = false;
        $('otpOnbSendBtn').textContent = 'Send Real SMS OTP';
      }
    });
    $('otpOnbVerifyForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const accId = $('otpOnbAccountId').value;
      const otp = getOtpBoxesValue();
      if (!/^\d{6}$/.test(otp)) return toast("Enter all 6 digits of the Domino's SMS OTP.", 'error');
      try {
        const r = await api(`/api/admin/accounts/${accId}/otp-verify`, { method: 'POST', body: { otp } });
        toast(
          r.categorySource === 'auto_detected'
            ? `Session saved & auto-detected as ${String(r.account?.category || '').toUpperCase()} (${r.classification?.reason || ''})`
            : 'OTP verified & real session saved!',
          'success'
        );
        showOtpRaw({
          verified: true,
          category: r.account?.category,
          categorySource: r.categorySource,
          classification: r.classification,
          argsSent: r.argsSent,
          toolSchemaInfo: r.toolSchemaInfo,
          response: r.data
        });
        clearOtpBoxes();
        $('otpOnbVerifyDrawer').classList.add('hidden');
        $('otpOnboardSendForm').reset();
        hideOtpTrace();
        loadAdminAccounts();
        loadAdminOverview();
      } catch (err) {
        const needsProxy = [403, 407].includes(err.status) || ['CLOUDFRONT_BLOCKED', 'PROXY_AUTH_FAILED', 'INVALID_PROXY_URL'].includes(err.data?.code);
        showOtpTrace(`VERIFY HTTP ${err.status || 'ERR'} · ${err.message}`, needsProxy);
        if (err.data?.data || err.data?.argsSent || err.data?.attempts || err.data?.toolSchemaInfo) {
          showOtpRaw({
            argsSent: err.data.argsSent,
            error: err.message,
            attempts: err.data.attempts,
            toolSchemaInfo: err.data.toolSchemaInfo,
            response: err.data.data
          });
        }
        toast(err.message, 'error');
      }
    });
    $('otpOnbCancelBtn').addEventListener('click', () => {
      clearOtpBoxes();
      $('otpOnbVerifyDrawer').classList.add('hidden');
    });

    // Session JSON Import / Export (Single & Bulk)
    const parseJsonSessionsPreview = (rawText) => {
      const parsed = JSON.parse(rawText || '');
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.accounts)
        ? parsed.accounts
        : parsed?.account && typeof parsed.account === 'object'
        ? [parsed.account]
        : parsed && typeof parsed === 'object'
        ? [parsed]
        : [];
      if (!list.length) throw new Error('No session objects found in JSON.');
      const valid = [];
      const invalid = [];
      list.forEach((item, idx) => {
        const phone = normIndianPhone(item?.phone || item?.mobile || item?.mobileNumber || '');
        const tok = String(item?.sessionToken || item?.session_token || item?.token || '').trim();
        const okPhone = /^[6-9]\d{9}$/.test(phone) && !/^(\d)\1{9}$/.test(phone);
        if (!okPhone) invalid.push(`Row ${idx + 1}: invalid mobile "${item?.phone || item?.mobile || ''}"`);
        else if (!tok || tok.length < 8) invalid.push(`Row ${idx + 1} (${phone}): missing sessionToken`);
        else valid.push({ phone, label: item.label || phone.slice(-4), category: item.category || 'fresh', hasCartId: Boolean(item.cartId || item.cart_id) });
      });
      return { total: list.length, valid, invalid };
    };

    $('toggleImportJsonBtn')?.addEventListener('click', () => {
      $('sessionJsonImportPanel')?.classList.toggle('hidden');
    });
    $('closeImportJsonBtn')?.addEventListener('click', () => {
      $('sessionJsonImportPanel')?.classList.add('hidden');
    });
    $('sessionImportFile')?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const txt = await file.text();
        $('sessionImportTextarea').value = txt;
        toast(`Loaded ${file.name} — click Validate & Preview or Import.`, 'success');
      } catch (err) {
        toast(`Could not read file: ${err.message}`, 'error');
      }
    });
    $('sessionImportPreviewBtn')?.addEventListener('click', () => {
      const box = $('sessionImportResult');
      if (!box) return;
      box.classList.remove('hidden');
      try {
        const p = parseJsonSessionsPreview($('sessionImportTextarea').value.trim());
        const lines = [
          `Parsed ${p.total} entry/entries: ${p.valid.length} valid, ${p.invalid.length} invalid`,
          ...p.valid.slice(0, 8).map((v) => `  ✓ ${v.phone} (${v.label} · ${v.category}${v.hasCartId ? ' · cartId' : ''})`),
          ...p.invalid.slice(0, 8).map((m) => `  ✕ ${m}`)
        ];
        box.textContent = lines.join('\n');
      } catch (err) {
        box.textContent = `JSON error: ${err.message}`;
      }
    });
    $('sessionImportSubmitBtn')?.addEventListener('click', async () => {
      const txt = $('sessionImportTextarea').value.trim();
      const box = $('sessionImportResult');
      if (!txt) return toast('Paste JSON or choose a .json backup file first.', 'error');
      try {
        $('sessionImportSubmitBtn').disabled = true;
        const r = await api('/api/admin/accounts/import', {
          method: 'POST',
          body: {
            jsonText: txt,
            autoDetect: Boolean($('sessionImportAutoDetect')?.checked)
          }
        });
        if (box) {
          box.classList.remove('hidden');
          box.textContent = [
            `Imported: ${r.imported} · Updated: ${r.updated} · Skipped: ${r.skipped}`,
            ...(r.errors || []).slice(0, 10).map((e) => `  ✕ Row ${e.row}: ${e.error}`)
          ].join('\n');
        }
        toast(`Sessions imported (${r.imported} new, ${r.updated} updated${r.skipped ? `, ${r.skipped} skipped` : ''}).`, r.ok ? 'success' : 'error');
        loadAdminAccounts();
        loadAdminOverview();
      } catch (err) {
        if (box) {
          box.classList.remove('hidden');
          box.textContent = `Import failed: ${err.message}`;
        }
        toast(err.message, 'error');
      } finally {
        $('sessionImportSubmitBtn').disabled = false;
      }
    });
    $('copyAllSessionsBtn')?.addEventListener('click', async () => {
      try {
        const r = await api('/api/admin/accounts/export');
        if (!r.count) return toast('No saved sessions to export yet.', 'info');
        await navigator.clipboard.writeText(JSON.stringify(r, null, 2));
        toast(`Copied ${r.count} session(s) JSON backup to clipboard!`, 'success');
      } catch (err) {
        toast(err.message || 'Could not export sessions.', 'error');
      }
    });
    $('exportAllSessionsBtn')?.addEventListener('click', async () => {
      try {
        const r = await api('/api/admin/accounts/export');
        if (!r.count) return toast('No saved sessions to export yet.', 'info');
        const blob = new Blob([JSON.stringify(r, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `s-dominos-sessions-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        toast(`Downloaded ${r.count} session(s) JSON backup!`, 'success');
      } catch (err) {
        toast(err.message || 'Could not download backup.', 'error');
      }
    });

    $('closeIdleSessionsBtn').addEventListener('click', async () => {
      const btn = $('closeIdleSessionsBtn');
      setBtnBusy(btn, 'Closing…');
      try {
        const r = await api('/api/admin/accounts/close-idle', { method: 'POST' });
        toast(`Closed ${r.closedNow} idle session(s)${r.mcpTransportClosed ? ' + MCP transport' : ''}.`, 'success');
        loadAdminAccounts();
        loadAdminOverview();
        loadAdminHealthCheck();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        clearBtnBusy(btn);
      }
    });
    $('checkAllSessionsBtn').addEventListener('click', async () => {
      const btn = $('checkAllSessionsBtn');
      setBtnBusy(btn, 'Checking…');
      try {
        const r = await api('/api/admin/accounts/health-check', { method: 'POST' });
        const rep = r.report || [];
        const activeN = rep.filter((x) => x.status === 'active').length;
        const expN = rep.filter((x) => x.status === 'expired').length;
        const coolN = rep.filter((x) => x.status === 'cooldown').length;
        const parts = [`${activeN} active`, expN ? `${expN} expired` : '', coolN ? `${coolN} cooldown` : ''].filter(Boolean);
        toast(`Checked ${rep.length} session(s): ${parts.join(' · ') || 'done'}.`, expN > 0 ? 'error' : 'success');
        loadAdminAccounts();
        loadAdminOverview();
        loadAdminHealthCheck();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        clearBtnBusy(btn);
      }
    });

    $('clearAllSessionsBtn')?.addEventListener('click', async () => {
      const count = document.querySelectorAll('#adminAccountsBody [data-acc-del]').length;
      if (!count) return toast('No sessions to clear.', 'info');
      if (!window.confirm(`Permanently clear ALL ${count} session(s) from the database?\n\nThis wipes every Domino's token, cached store, menu cache, and router lease. This cannot be undone.`)) {
        return;
      }
      const btn = $('clearAllSessionsBtn');
      setBtnBusy(btn, 'Clearing…');
      try {
        const r = await api('/api/admin/accounts', { method: 'DELETE' });
        state.menu = null;
        state.store = null;
        renderStoreAndMenu();
        toast(`Cleared ${r.clearedCount} session(s) & all backend caches.`, 'success');
        loadAdminAccounts();
        loadAdminOverview();
        loadAdminHealthCheck();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        clearBtnBusy(btn);
      }
    });

    $('adminAddAccountForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const r = await api('/api/admin/accounts', {
          method: 'POST',
          body: {
            label: $('accLabel').value,
            phone: $('accPhone').value,
            category: $('accCategory').value,
            dailyOrderCap: Number($('accCap').value),
            sessionToken: $('accToken').value
          }
        });
        e.target.reset();
        toast(
          r.account?.categorySource === 'auto_detected'
            ? `Saved & auto-detected as ${String(r.account.category).toUpperCase()} (${r.classification?.reason || ''})`
            : 'Session token saved to pool.',
          'success'
        );
        loadAdminAccounts();
        loadAdminOverview();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    $('adminAddPromoForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/admin/promos', {
          method: 'POST',
          body: {
            code: $('prmCode').value,
            description: $('prmDesc').value,
            category: $('prmCat').value,
            minCartValue: Number($('prmMinCart').value),
            discountType: $('prmType').value,
            discountValue: Number($('prmVal').value),
            maxDiscount: Number($('prmMax').value),
            maxUses: Number($('prmUses').value)
          }
        });
        e.target.reset();
        toast('Hidden promo rule saved!', 'success');
        loadAdminPromos();
        loadAdminOverview();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    $('adminAddGcForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/admin/gift-cards', {
          method: 'POST',
          body: {
            code: $('gcCode').value,
            pin: $('gcPin').value,
            initialValue: Number($('gcVal').value),
            expiresAt: $('gcExp').value
          }
        });
        e.target.reset();
        toast('Gift card added to vault!', 'success');
        loadAdminGiftCards();
        loadAdminOverview();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    $('gcTestForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const out = $('gcTestOutput');
      if (out) {
        out.classList.remove('hidden');
        out.textContent = 'Running live gift card adapter test...';
      }
      try {
        const res = await api('/api/admin/gift-cards/test-adapter', {
          method: 'POST',
          body: {
            action: $('gcTestAction')?.value || 'balance',
            code: $('gcTestCode')?.value.trim() || '',
            pin: $('gcTestPin')?.value.trim() || '',
            cartId: $('gcTestCartId')?.value.trim() || '',
            amount: $('gcTestAmount')?.value ? Number($('gcTestAmount').value) : undefined
          }
        });
        if (out) out.textContent = JSON.stringify(res, null, 2);
        toast(res.message || 'Adapter test succeeded.', res.ok ? 'success' : 'error');
      } catch (err) {
        if (out) out.textContent = JSON.stringify({ ok: false, error: err.message }, null, 2);
        toast(err.message, 'error');
      }
    });

    $('adminUpiForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/admin/settings', {
          method: 'PUT',
          body: { upiId: $('adminUpiIdInput').value, upiName: $('adminUpiNameInput').value }
        });
        toast('Merchant UPI QR settings saved!', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    $('adminSettingsForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const rawProxy = $('cfgProxyUrl').value.trim();
      const rawGcHeaders = $('cfgGcHeadersJson') ? $('cfgGcHeadersJson').value.trim() || '{}' : '{}';
      try {
        const parsedHeaders = JSON.parse(rawGcHeaders);
        if (!parsedHeaders || typeof parsedHeaders !== 'object' || Array.isArray(parsedHeaders)) {
          throw new Error('Must be a JSON object');
        }
      } catch (hdrErr) {
        return toast(`Invalid Gift Card Headers JSON: ${hdrErr.message}`, 'error');
      }
      try {
        await api('/api/admin/settings', {
          method: 'PUT',
          body: {
            mcpEndpoint: $('cfgMcpEndpoint').value.trim(),
            proxyUrl: rawProxy.includes('****') ? '***KEEP***' : rawProxy,
            proxyEnabled: $('cfgProxyEnabled').checked,
            rateLimits: {
              userPerMinute: Number($('cfgUserRpm').value),
              globalPerMinute: Number($('cfgGlobalRpm').value),
              dailyProxyRequests: Number($('cfgDailyReqs').value),
              dailyProxyMB: Number($('cfgDailyMB').value),
              supportMsgsPerMinute: Number($('cfgSupMsgs').value),
              supportImagesPerHour: Number(state.lastSettings?.rateLimits?.supportImagesPerHour || 8)
            },
            bulkDefaults: {
              concurrency: Number($('cfgBulkConc').value),
              delayMs: Number($('cfgBulkDelay').value),
              autoAssignSession: true,
              autoApplyPromo: true,
              autoApplyGiftCard: true,
              splitPerItemOrCombo: $('cfgSplitItems').checked,
              sessionStrategy: $('cfgSessionStrategy').value
            },
            webAdapters: {
              giftCardBalanceUrl: $('cfgGcBalUrl').value.trim(),
              giftCardApplyUrl: $('cfgGcApplyUrl').value.trim(),
              giftCardMethod: $('cfgGcMethod') ? $('cfgGcMethod').value : 'POST',
              giftCardHeadersJson: rawGcHeaders,
              logoutUrl: $('cfgLogoutUrl').value.trim()
            }
          }
        });
        toast('Settings & proxy pool updated!', 'success');
        loadAdminConnections();
        loadAdminHealthCheck();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    $('overviewOpenSpeedBtn')?.addEventListener('click', () => switchAdminTab('connections'));
    document.querySelectorAll('#speedModeSeg .seg-btn').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const mode = btn.dataset.speedMode;
        try {
          const r = await api('/api/admin/speed-mode', { method: 'PUT', body: { speedMode: mode } });
          renderSpeedTelemetry(r.speed, r.tuning);
          toast(`Speed profile set to ${mode.toUpperCase()} (${r.tuning.viaProxy ? 'Proxy' : 'Direct'}).`, 'success');
        } catch (err) {
          toast(err.message, 'error');
        }
      })
    );
    $('speedResetBtn')?.addEventListener('click', async () => {
      try {
        const r = await api('/api/admin/speed-stats/reset', { method: 'POST' });
        renderSpeedTelemetry(r.speed, r.tuning);
        toast('Speed telemetry reset.', 'info');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    $('probeMcpBtn').addEventListener('click', async () => {
      $('probeResultBox').textContent = 'Probing live Domino\'s MCP endpoint...';
      try {
        const r = await api('/api/admin/connections/probe', { method: 'POST' });
        $('probeResultBox').textContent = `[${r.mode}] ${r.message} (${r.latencyMs}ms · viaProxy=${r.viaProxy})`;
        loadAdminConnections();
        loadAdminHealthCheck();
      } catch (err) {
        $('probeResultBox').textContent = `ERROR: ${err.message}`;
      }
    });

    $('mcpToolSearch')?.addEventListener('input', () => {
      state.mcpSearch = $('mcpToolSearch').value || '';
      renderMcpToolList(false);
    });
    $('runnerToolSelect').addEventListener('change', () => {
      const t = state.mcpTools.find((x) => x.name === $('runnerToolSelect').value);
      if (t) $('runnerArgsInput').value = JSON.stringify(t.sampleArgs || {}, null, 2);
      renderRunnerMeta(t || null);
    });
    $('runnerResetArgsBtn')?.addEventListener('click', () => {
      const t = state.mcpTools.find((x) => x.name === $('runnerToolSelect').value);
      if (!t) return;
      $('runnerArgsInput').value = JSON.stringify(t.sampleArgs || {}, null, 2);
      toast(`Reset sample args for ${t.name}`, 'success');
    });
    $('runnerFormatBtn')?.addEventListener('click', () => {
      try {
        const parsed = JSON.parse($('runnerArgsInput').value || '{}');
        $('runnerArgsInput').value = JSON.stringify(parsed, null, 2);
      } catch (err) {
        toast(`Invalid JSON: ${err.message}`, 'error');
      }
    });
    $('runnerCopyOutBtn')?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText($('runnerOutput').textContent || '');
        toast('Output copied to clipboard.', 'success');
      } catch {
        toast('Select and copy manually from the console.', 'info');
      }
    });
    $('runnerClearOutBtn')?.addEventListener('click', () => {
      $('runnerOutput').textContent = 'Ready...';
    });
    $('runMcpToolBtn').addEventListener('click', async () => {
      const toolName = $('runnerToolSelect').value;
      if (!toolName) return toast('Select an MCP tool first.', 'error');
      const toolObj = state.mcpTools.find((x) => x.name === toolName);
      if (toolObj?.safety === 'destructive') {
        const ok = window.confirm(`"${toolName}" is marked DESTRUCTIVE and may place or modify a real Domino's order. Continue?`);
        if (!ok) return;
      }
      try {
        const args = JSON.parse($('runnerArgsInput').value || '{}');
        $('runMcpToolBtn').disabled = true;
        $('runnerOutput').textContent = `Executing ${toolName}...`;
        const resp = await api('/api/admin/connections/run-tool', {
          method: 'POST',
          body: {
            toolName,
            args,
            accountId: $('runnerAccountSelect').value || null
          }
        });
        $('runnerOutput').textContent = JSON.stringify(resp, null, 2);
      } catch (err) {
        if (err.data) {
          $('runnerOutput').textContent = JSON.stringify(err.data, null, 2);
        } else {
          $('runnerOutput').textContent = `ERROR: ${err.message}`;
        }
      } finally {
        $('runMcpToolBtn').disabled = false;
      }
    });

    $('adminUploadImgForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData();
      fd.append('skuId', $('imgSkuInput').value.trim());
      fd.append('image', $('imgFileInput').files[0]);
      try {
        const r = await api('/api/admin/menu/upload-image', { method: 'POST', body: fd });
        toast(`Uploaded image for ${r.skuId}!`, 'success');
        e.target.reset();
        loadAdminMenuAudit();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    $('importMenuBtn').addEventListener('click', async () => {
      try {
        const parsed = JSON.parse($('importMenuJson').value || '{}');
        const res = await api('/api/admin/menu/import-json', { method: 'POST', body: parsed });
        toast(`Imported ${res.menu.items.length} items & cached images!`, 'success');
        loadAdminMenuAudit();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // Admin Support Inbox
    $('adminAttachImgBtn').addEventListener('click', () => $('adminChatImage').click());
    $('adminChatForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.adminActiveThreadId) return;
      const fd = new FormData();
      fd.append('threadId', state.adminActiveThreadId);
      fd.append('text', $('adminChatInput').value.trim());
      fd.append('asAdmin', 'true');
      if ($('adminChatImage').files[0]) fd.append('image', $('adminChatImage').files[0]);
      try {
        await api('/api/support/messages', { method: 'POST', body: fd });
        $('adminChatInput').value = '';
        $('adminChatImage').value = '';
        loadSupportThreads(true);
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    $('adminResolveThreadBtn').addEventListener('click', async () => {
      if (!state.adminActiveThreadId) return;
      try {
        await api(`/api/support/threads/${state.adminActiveThreadId}`, { method: 'PATCH', body: { status: 'resolved' } });
        loadSupportThreads(true);
        toast('Thread resolved.', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // Custom Admin Modals
    $('otpVerifyModalForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const accId = $('otpModalAccId').value;
      const otp = $('otpModalCode').value.replace(/\D/g, '');
      if (!/^\d{6}$/.test(otp)) return toast('Enter the exact 6-digit SMS OTP.', 'error');
      try {
        const r = await api(`/api/admin/accounts/${accId}/otp-verify`, { method: 'POST', body: { otp } });
        closeModal('otpVerifyModal');
        toast(
          r.categorySource === 'auto_detected'
            ? `Session saved & auto-detected as ${String(r.account?.category || '').toUpperCase()} (${r.classification?.reason || ''})`
            : 'OTP verified & session saved!',
          'success'
        );
        loadAdminAccounts();
        loadAdminOverview();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    $('cancelOrderForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const oid = $('cancelOrderId').value;
      try {
        const r = await api(`/api/admin/orders/${oid}/tracking`, {
          method: 'PATCH',
          body: {
            status: 'CANCELLED',
            cancellationReason: $('cancelReasonInput').value.trim(),
            refundToWallet: $('cancelRefundCheck').checked
          }
        });
        closeModal('cancelOrderModal');
        toast(r.refunded ? 'Order cancelled & refunded to wallet.' : 'Order cancelled (no confirmed payment to refund).', 'success');
        loadAdminOrders();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    $('walletAdjustForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api(`/api/admin/users/${$('walAdjUserId').value}/wallet-adjust`, {
          method: 'POST',
          body: {
            amount: Number($('walAdjAmount').value),
            note: $('walAdjNote').value.trim()
          }
        });
        closeModal('walletAdjustModal');
        toast('Wallet adjusted.', 'success');
        loadAdminWallets();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }

  // ---------- Boot ----------
  async function init() {
    loadCartFromStorage();
    bindEvents();
    updateCartBadge();
    try {
      const saved = JSON.parse(localStorage.getItem('sdo_last_loc') || 'null');
      if (saved && hasValidCoordsClient(saved.lat, saved.lng)) {
        state.lastResolvePayload = {
          lat: Number(saved.lat),
          lng: Number(saved.lng),
          ...(saved.payload?.searchQuery ? { searchQuery: saved.payload.searchQuery } : {})
        };
        showGeoReadout({
          name: saved.label || 'Last detected location',
          pincode: saved.pincode || '',
          lat: Number(saved.lat),
          lng: Number(saved.lng)
        });
      } else if (saved?.payload?.searchQuery && String(saved.payload.searchQuery).trim().length >= 3) {
        const sq = String(saved.payload.searchQuery).trim();
        state.lastResolvePayload = { searchQuery: sq };
        state.lastQuery = sq;
        showGeoReadout({
          name: saved.label || sq,
          pincode: saved.pincode || (/^\d{6}$/.test(sq) ? sq : ''),
          lat: null,
          lng: null
        });
      }
    } catch {
      // ignore invalid saved location
    }
    await loadSession();
    try {
      const h = await api('/api/health');
      const isAdmin = Boolean(state.user?.isAdmin);
      applyHealthBadge(h.activeSessions, h.proxyEnabled);
      if (h.activeSessions > 0) {
        const p = state.lastResolvePayload;
        if (p && (hasValidCoordsClient(p.lat, p.lng) || (p.searchQuery && String(p.searchQuery).trim().length >= 3))) {
          resolveLocation(p, false);
        }
      } else if (isAdmin && h.ephemeralDisk) {
        toast('Note: Render free disk resets saved OTP sessions on every deploy. Re-verify OTP or mount DATA_DIR.', 'info');
      }
    } catch {
      setConnBadge('OFFLINE', false);
    }

    setInterval(async () => {
      if (document.hidden || !state.store?.deliverable) return;
      if (state.lastResolvePayload) {
        resolveLocation(state.lastResolvePayload, true);
      } else if (state.store?.storeId) {
        try {
          const data = await api(`/api/menu?storeId=${encodeURIComponent(state.store.storeId)}&refresh=1`);
          if (data.menu) {
            state.menu = data.menu;
            if (data.store) state.store = data.store;
            reconcileCartWithLiveMenu(state.menu);
            renderStoreAndMenu();
          }
        } catch {
          // silent background refresh failure
        }
      }
    }, 180_000);
  }

  init();
})();
