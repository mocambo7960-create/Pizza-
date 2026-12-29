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
    searchQuery: '',
    cart: [],
    bulkDraftLegs: null,
    customItem: null,
    activeThreadId: null,
    adminActiveThreadId: null,
    mcpTools: [],
    mcpCatFilter: 'All',
    mcpSearch: '',
    addresses: [],
    selectedCheckoutAddrId: '',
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

  function toast(msg, kind = 'info') {
    const stack = $('toastStack');
    if (!stack) return;
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = msg;
    el.addEventListener('click', () => el.remove());
    stack.appendChild(el);
    setTimeout(() => el.remove(), 3800);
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
  }

  function statusBadge(s) {
    const up = String(s || '').toUpperCase();
    if (['DELIVERED', 'APPROVED', 'ACTIVE', 'AVAILABLE', 'ORDER_PLACED', 'CONFIRMED', 'HEALTHY', 'ANSWERED', 'RESOLVED', 'LIVE_MCP'].includes(up)) {
      return `<span class="badge b-green">${esc(s)}</span>`;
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
      return `<span class="badge b-blue">${esc(s)}</span>`;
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
                const hasCoords = Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)) && p.lat !== null && p.lng !== null;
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
    const hasCoords = Number.isFinite(Number(geo.lat)) && Number.isFinite(Number(geo.lng)) && geo.lat !== null && geo.lng !== null;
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
    if (geo.city && !$('addrCity').value) $('addrCity').value = geo.city;
    if (geo.pincode && !$('addrPincode').value) $('addrPincode').value = geo.pincode;
    if (geo.road && !$('addrStreet').value) $('addrStreet').value = geo.road;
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
      $('liveStateGeoChip').textContent = `${geo.displayName || geo.name}${coordLabel}`;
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
    try {
      const label = geo?.name || geo?.city || payload?.searchQuery || '';
      localStorage.setItem(
        'sdo_last_loc',
        JSON.stringify({
          payload,
          label,
          pincode: geo?.pincode || '',
          lat: geo?.lat ?? payload?.lat ?? null,
          lng: geo?.lng ?? payload?.lng ?? null,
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
      const crusts = live.crusts || [];
      const matchCrust = crusts.find((cr) => getCrustName(cr) === c.crust);
      const nextPrice = Number(matchSize?.price ?? live.basePrice ?? c.unitPrice) + getCrustPrice(matchCrust);
      if (Math.abs(nextPrice - Number(c.unitPrice || 0)) > 0.001) {
        updatedCount += 1;
      }
      nextCart.push({
        ...c,
        name: live.name || c.name,
        image: live.image || c.image,
        sizeId: matchSize ? matchSize.sizeId : c.sizeId,
        sizeName: matchSize?.name || c.sizeName,
        unitPrice: nextPrice
      });
    }

    if (removedCount || updatedCount) {
      state.cart = nextCart;
      updateCartBadge();
      const parts = [];
      if (updatedCount) parts.push(`${updatedCount} item price${updatedCount > 1 ? 's' : ''} updated`);
      if (removedCount) parts.push(`${removedCount} unavailable item${removedCount > 1 ? 's' : ''} removed`);
      toast(`Live store sync: ${parts.join(', ')}.`, removedCount ? 'error' : 'info');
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
      if (!forceRefresh) {
        if (data.store?.deliverable) toast(`Live store connected: ${data.store.name}`, 'success');
        else toast("Domino's doesn't deliver to this location yet.", 'error');
      } else if (data.store?.deliverable) {
        const changes = (data.menu?.priceChanges || []).length;
        toast(
          changes
            ? `Prices refreshed — ${changes} live price change${changes > 1 ? 's' : ''} detected.`
            : 'Live menu & prices are up to date.',
          'success'
        );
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
      return showGpsError('Your browser does not support GPS location. Open this site in Chrome/Safari with HTTPS.');
    }
    setGpsLocating(true);
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        try {
          if ($('gpsStatusTitle')) $('gpsStatusTitle').textContent = 'Checking nearest Domino\'s store…';
          await resolveLocation({ lat: pos.coords.latitude, lng: pos.coords.longitude });
        } finally {
          setGpsLocating(false);
        }
      },
      (err) => {
        setGpsLocating(false);
        if (err?.code === 1) {
          showGpsError('Location permission was denied. Click the lock/site-settings icon in your browser bar, allow Location, and tap Detect again.');
        } else if (err?.code === 3) {
          showGpsError('GPS timed out. Move near a window or enable High Accuracy Location, then try again.');
        } else {
          showGpsError('Could not read GPS right now. Ensure device Location/GPS is turned on and retry.');
        }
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
        const sz = (item.sizes || [])[0];
        const cr = (item.crusts || [])[0];
        state.bulkDraftLegs = null;
        state.cart.push({
          skuId: item.skuId,
          name: item.name,
          menuType: item.menuType,
          sizeId: sz?.sizeId || '',
          sizeName: sz?.name || 'Standard',
          crust: getCrustName(cr),
          quantity: 1,
          unitPrice: Number(sz?.price ?? item.basePrice ?? 0) + getCrustPrice(cr),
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

    if (s) {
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
      $('heroStoreBadge').textContent = deliverable ? `Store ${s.storeId}` : 'Unavailable';
      $('unserviceableQueryLabel').textContent = state.lastQuery || s.city || 'this area';
      $('unserviceableDetail').textContent = s.rawMessage
        ? `Domino's returned: ${s.rawMessage}`
        : 'Try moving to a nearby deliverable area and tap Re-detect Location.';
    }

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
          <h3>Store ${esc(s.storeId)} is deliverable, but the live menu couldn't load</h3>
          <p class="muted">${esc(isAdmin ? m.menuError : 'We could not load live items for this store right now. Please tap Retry Menu Sync in a moment.')}</p>
          <div class="btn-row center-row mt-12">
            <button class="btn btn-primary" id="menuErrorRetryBtn" type="button">↻ Retry Menu Sync</button>
            ${isAdmin && m.menuDebug ? '<button class="btn btn-outline" id="menuCopyDebugBtn" type="button">Copy Debug JSON</button>' : ''}
          </div>
        </div>`;
      $('menuErrorRetryBtn')?.addEventListener('click', () =>
        resolveLocation(state.lastResolvePayload || { searchQuery: s.storeId }, true)
      );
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

    const cats = ['All', ...(m?.categories || [])];
    if (!cats.includes(state.selectedCategory)) state.selectedCategory = 'All';
    $('categoryPills').innerHTML = cats
      .map(
        (c) =>
          `<button class="toggle-chip ${state.selectedCategory === c ? 'active' : ''}" data-cat="${esc(c)}" type="button">${esc(c)}</button>`
      )
      .join('');
    $('categoryPills')
      .querySelectorAll('button')
      .forEach((b) =>
        b.addEventListener('click', () => {
          state.selectedCategory = b.dataset.cat;
          renderStoreAndMenu();
        })
      );

    const q = state.searchQuery.trim().toLowerCase();
    const items = (m?.items || []).filter((it) => {
      if (state.selectedCategory !== 'All' && it.category !== state.selectedCategory) return false;
      if (state.vegOnly && !it.isVeg) return false;
      if (q && !`${it.name} ${it.description} ${it.category}`.toLowerCase().includes(q)) return false;
      return true;
    });

    if (!items.length) {
      $('menuGrid').innerHTML = `<div class="surface menu-grid-span"><p class="muted">${
        (m?.items || []).length
          ? 'No items match your filter at this store.'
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
        const sizeCount = (it.sizes || []).length;
        const inCartQty = qtyBySku.get(String(it.skuId)) || 0;
        const actionHtml = inCartQty
          ? `<div class="mc-actions">
               ${sizeCount > 1 ? `<button class="btn btn-outline btn-sm" data-add-sku="${esc(it.skuId)}" type="button" title="Choose another size or crust">Options</button>` : ''}
               <div class="qty-stepper">
                 <button type="button" data-qty-dec="${esc(it.skuId)}" aria-label="Remove one">−</button>
                 <span>${inCartQty}</span>
                 <button type="button" data-qty-inc="${esc(it.skuId)}" aria-label="Add one">+</button>
               </div>
             </div>`
          : `<button class="btn btn-primary btn-sm" data-add-sku="${esc(it.skuId)}" type="button">${sizeCount > 1 ? 'Customize' : '+ Add'}</button>`;
        return `
      <article class="menu-card">
        <div class="mc-img">
          <img src="${esc(it.image || '/images/margherita.jpg')}" alt="${esc(it.name)}" loading="lazy" onerror="this.onerror=null;this.src='/images/margherita.jpg'" />
          <span class="veg-dot ${it.isVeg ? '' : 'nv'}" title="${it.isVeg ? 'Veg' : 'Non-Veg'}"></span>
          ${it.isBestseller ? '<span class="best-tag">Bestseller</span>' : ''}
          ${sizeCount > 1 ? `<span class="size-pill">${sizeCount} sizes</span>` : ''}
        </div>
        <div class="mc-body">
          <h3>${esc(it.name)}</h3>
          <p>${esc(it.description || '')}</p>
          <div class="mc-foot">
            <span class="price">${inr(it.basePrice)}</span>
            ${actionHtml}
          </div>
        </div>
      </article>`;
      })
      .join('');

    $('menuGrid')
      .querySelectorAll('[data-add-sku]')
      .forEach((btn) => btn.addEventListener('click', () => openCustomizer(btn.dataset.addSku)));
    $('menuGrid')
      .querySelectorAll('[data-qty-dec]')
      .forEach((btn) => btn.addEventListener('click', () => changeSkuCartQty(btn.dataset.qtyDec, -1)));
    $('menuGrid')
      .querySelectorAll('[data-qty-inc]')
      .forEach((btn) => btn.addEventListener('click', () => changeSkuCartQty(btn.dataset.qtyInc, 1)));
  }

  // ---------- Customizer & Cart ----------
  function openCustomizer(skuId) {
    const item = (state.menu?.items || []).find((i) => i.skuId === skuId);
    if (!item) return;
    state.customItem = item;
    $('custItemName').textContent = item.name;
    $('custItemImg').src = item.image || '/images/margherita.jpg';
    $('custItemDesc').textContent = item.description || '';
    $('custSizeSelect').innerHTML = (item.sizes || [])
      .map((s) => `<option value="${esc(s.sizeId)}" data-price="${Number(s.price || 0)}">${esc(s.name)} — ${inr(s.price)}</option>`)
      .join('');
    const crusts = item.crusts?.length ? item.crusts : [{ name: 'Standard', price: 0 }];
    $('custCrustSelect').innerHTML = crusts
      .map((c) => {
        const name = getCrustName(c);
        const extra = getCrustPrice(c);
        return `<option value="${esc(name)}" data-extra="${extra}">${esc(name)}${extra ? ` (+${inr(extra)})` : ''}</option>`;
      })
      .join('');
    $('custQtyInput').value = 1;
    updateCustomizerPrice();
    openModal('customizeModal');
  }

  function updateCustomizerPrice() {
    if (!state.customItem) return;
    const szOpt = $('custSizeSelect').selectedOptions[0];
    const crOpt = $('custCrustSelect').selectedOptions[0];
    const qty = Math.max(1, Number($('custQtyInput').value || 1));
    const unit = Number(szOpt?.dataset.price || 0) + Number(crOpt?.dataset.extra || 0);
    $('custComputedPrice').textContent = inr(unit * qty);
  }

  function addCustomizedItemToCart() {
    const item = state.customItem;
    if (!item) return;
    const szOpt = $('custSizeSelect').selectedOptions[0];
    const crOpt = $('custCrustSelect').selectedOptions[0];
    const qty = Math.max(1, Math.min(20, Number($('custQtyInput').value || 1)));
    const unitPrice = Number(szOpt?.dataset.price || 0) + Number(crOpt?.dataset.extra || 0);

    state.bulkDraftLegs = null;
    state.cart.push({
      skuId: item.skuId,
      name: item.name,
      menuType: item.menuType,
      sizeId: szOpt?.value || '',
      sizeName: (item.sizes || []).find((s) => String(s.sizeId) === String(szOpt?.value))?.name || 'Standard',
      crust: $('custCrustSelect').value,
      quantity: qty,
      unitPrice,
      image: item.image
    });
    updateCartBadge();
    if (state.store?.deliverable) renderStoreAndMenu();
    closeModal('customizeModal');
    toast(`Added ${qty}× ${item.name} to cart`, 'success');
  }

  function updateCartBadge() {
    const count = state.cart.reduce((s, i) => s + i.quantity, 0);
    const total = state.cart.reduce((s, i) => s + i.unitPrice * i.quantity, 0);
    $('cartCountLabel').textContent = String(count);
    $('openCartBtn').disabled = !state.store?.deliverable && count === 0;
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

  function formatAddressLine(a = {}) {
    const head = [a.houseNo, a.floorTower, a.street].map((x) => cleanAddrText(x)).filter(Boolean).join(', ');
    const lm = cleanAddrText(a.landmark);
    const lmPart = lm ? (/^(near|opp|opposite|behind|next to|beside)\b/i.test(lm) ? lm : `Near ${lm}`) : '';
    const tail = [cleanAddrText(a.city), normPincode(a.pincode)].filter(Boolean).join(' - ');
    return [head, lmPart, tail].filter(Boolean).join(', ');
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
    const safeVal = ['Home', 'Work', 'Hostel', 'Other'].includes(value) ? value : 'Home';
    if ($(selectId)) $(selectId).value = safeVal;
    const container = $(pillsId);
    if (!container) return;
    container.querySelectorAll('.type-pill').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.typeVal === safeVal);
    });
  }

  function updateGpsPinTag(tagId, lat, lng) {
    const el = $(tagId);
    if (!el) return;
    const nLat = Number(lat);
    const nLng = Number(lng);
    if (lat !== '' && lat !== null && lat !== undefined && lng !== '' && lng !== null && lng !== undefined && Number.isFinite(nLat) && Number.isFinite(nLng)) {
      el.textContent = `GPS pinned: ${nLat.toFixed(5)}, ${nLng.toFixed(5)}`;
      el.classList.remove('hidden');
    } else {
      el.textContent = '';
      el.classList.add('hidden');
    }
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
    const addr = {
      houseNo: $(isProf ? 'profHouse' : 'addrHouse')?.value || '',
      floorTower: $(isProf ? 'profFloor' : 'addrFloor')?.value || '',
      street: $(isProf ? 'profStreet' : 'addrStreet')?.value || '',
      landmark: $(isProf ? 'profLandmark' : 'addrLandmark')?.value || '',
      city: $(isProf ? 'profCity' : 'addrCity')?.value || '',
      pincode: $(isProf ? 'profPincode' : 'addrPincode')?.value || ''
    };
    const formatted = formatAddressLine(addr);
    const notes = cleanAddrText($(isProf ? 'profInstructions' : 'addrInstructions')?.value || '');
    const recName = cleanAddrText($(isProf ? 'profRecName' : 'recName')?.value || '');
    const recPhone = formatIndianPhone($(isProf ? 'profRecPhone' : 'recPhone')?.value || '');
    const someone = Boolean($(isProf ? 'profForSomeoneElse' : 'recSomeoneElse')?.checked);
    if (!formatted) {
      out.classList.add('muted');
      out.textContent = 'Fill house no, landmark, city & pincode to preview.';
      return;
    }
    out.classList.remove('muted');
    const recText = recName || recPhone ? ` · ${someone ? 'Deliver to' : 'Call'} ${[recName, recPhone].filter(Boolean).join(' ')}` : '';
    out.textContent = `${formatted}${notes ? ` (Note: ${notes})` : ''}${recText}`;
  }

  function validateAddressFormFields(vals, ids, { requireReceiver = false } = {}) {
    clearFieldErrors(Object.values(ids).filter(Boolean));
    const errs = [];
    const addErr = (id, msg) => {
      if (id) setFieldError(id, msg);
      errs.push({ id, msg });
    };

    if (!vals.houseNo || vals.houseNo.length < 2) {
      addErr(ids.houseNo, 'Enter a valid Flat / House No (at least 2 characters).');
    }
    if (!vals.landmark || vals.landmark.length < 3) {
      addErr(ids.landmark, 'Enter a clear Landmark (at least 3 characters) for the rider.');
    }
    if (!vals.city || vals.city.length < 2 || !/[a-zA-Z]/.test(vals.city)) {
      addErr(ids.city, 'Enter a valid city name.');
    }
    if (!/^[1-9]\d{5}$/.test(vals.pincode)) {
      addErr(ids.pincode, 'Enter a valid 6-digit Indian pincode (starts with 1–9).');
    }

    const mustHaveReceiver = requireReceiver || Boolean(vals.forSomeoneElse);
    if (mustHaveReceiver && (!vals.receiverName || vals.receiverName.length < 2)) {
      addErr(ids.receiverName, vals.forSomeoneElse ? "Enter the receiver's full name." : 'Receiver name is required (min 2 chars).');
    } else if (vals.receiverName && vals.receiverName.length < 2) {
      addErr(ids.receiverName, 'Receiver name must be at least 2 characters.');
    }

    if (mustHaveReceiver && !/^[6-9]\d{9}$/.test(vals.receiverPhone)) {
      addErr(ids.receiverPhone, 'Enter a valid 10-digit Indian mobile (starts with 6–9).');
    } else if (vals.receiverPhone && !/^[6-9]\d{9}$/.test(vals.receiverPhone)) {
      addErr(ids.receiverPhone, 'Must be a valid 10-digit Indian mobile (starts with 6–9).');
    }

    if (ids.altPhone && vals.altPhone) {
      if (!/^[6-9]\d{9}$/.test(vals.altPhone)) {
        addErr(ids.altPhone, 'Backup mobile must be 10 digits (starts with 6–9).');
      } else if (vals.altPhone === vals.receiverPhone) {
        addErr(ids.altPhone, 'Alternate phone must be different from primary mobile.');
      }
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

  function fillAddressFromGps(btnEl, targets, mode = 'profile') {
    if (!navigator.geolocation) return toast('GPS geolocation is not supported by this browser.', 'error');
    const origHtml = btnEl.innerHTML;
    btnEl.disabled = true;
    btnEl.textContent = 'Locating…';
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        try {
          const { latitude, longitude } = pos.coords;
          const r = await api(`/api/location/reverse?lat=${encodeURIComponent(latitude)}&lng=${encodeURIComponent(longitude)}`);
          const p = r.place || {};
          if (p.road || p.suburb) $(targets.street).value = [p.road, p.suburb].filter(Boolean).join(', ');
          if (p.city) {
            $(targets.city).value = p.city;
            setFieldError(targets.city, '');
          }
          if (p.pincode) {
            $(targets.pincode).value = normPincode(p.pincode);
            setFieldError(targets.pincode, '');
          }
          if (!$(targets.landmark).value && p.name) {
            $(targets.landmark).value = p.name;
            setFieldError(targets.landmark, '');
          }
          if ($(targets.lat)) $(targets.lat).value = String(latitude);
          if ($(targets.lng)) $(targets.lng).value = String(longitude);
          updateGpsPinTag(targets.gpsTag, latitude, longitude);
          updateAddressPreview(mode);
          toast(`Filled area from GPS (${p.city || 'detected'}${p.pincode ? ` - ${p.pincode}` : ''})`, 'success');
        } catch (err) {
          toast(err.message || 'Could not resolve GPS address.', 'error');
        } finally {
          btnEl.disabled = false;
          btnEl.innerHTML = origHtml;
        }
      },
      (err) => {
        btnEl.disabled = false;
        btnEl.innerHTML = origHtml;
        toast(err.message || 'Location permission denied.', 'error');
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 }
    );
  }

  function resetAddressEditor() {
    if (!$('addressEditorForm')) return;
    $('addressEditorForm').reset();
    $('editAddrId').value = '';
    if ($('profAddrLat')) $('profAddrLat').value = '';
    if ($('profAddrLng')) $('profAddrLng').value = '';
    updateGpsPinTag('profAddrGpsTag', '', '');
    syncTypePills('profAddrTypePills', 'profAddrType', 'Home');
    clearFieldErrors(['profHouse', 'profLandmark', 'profCity', 'profPincode', 'profRecName', 'profRecPhone']);
    $('addrEditorTitle').textContent = 'Add New Address';
    $('saveAddressBtn').textContent = 'Save Address';
    $('profAddrDefault').checked = (state.addresses || []).length === 0;
    $('profCity').value = state.store?.city || '';
    $('profPincode').value = normPincode(state.store?.pincode || '');
    updateSomeoneElseUI('profile');
    updateAddressPreview('profile');
    $('addressEditorForm').classList.add('hidden');
  }

  function openAddressEditor(addr = null) {
    if (!state.user) return openModal('authModal');
    const form = $('addressEditorForm');
    if (!form) return;
    if (addr) {
      clearFieldErrors(['profHouse', 'profLandmark', 'profCity', 'profPincode', 'profRecName', 'profRecPhone']);
      $('editAddrId').value = addr.id || '';
      $('addrEditorTitle').textContent = `Edit ${addr.label || addr.addressType || 'Address'}`;
      $('saveAddressBtn').textContent = 'Update Address';
      $('profAddrLabel').value = addr.label || '';
      syncTypePills('profAddrTypePills', 'profAddrType', addr.addressType || 'Home');
      $('profHouse').value = addr.houseNo || '';
      $('profFloor').value = addr.floorTower || '';
      $('profStreet').value = addr.street || '';
      $('profLandmark').value = addr.landmark || '';
      $('profCity').value = addr.city || '';
      $('profPincode').value = normPincode(addr.pincode || '');
      $('profInstructions').value = addr.instructions || '';
      $('profForSomeoneElse').checked = Boolean(addr.forSomeoneElse);
      $('profRecName').value = addr.receiverName || '';
      $('profRecPhone').value = normIndianPhone(addr.receiverPhone || '');
      $('profAddrDefault').checked = Boolean(addr.isDefault);
      if ($('profAddrLat')) $('profAddrLat').value = addr.lat ?? '';
      if ($('profAddrLng')) $('profAddrLng').value = addr.lng ?? '';
      updateGpsPinTag('profAddrGpsTag', addr.lat, addr.lng);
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
    clearFieldErrors(['addrHouse', 'addrLandmark', 'addrCity', 'addrPincode', 'recName', 'recPhone', 'recAltPhone']);
    if ($('addrHouse')) $('addrHouse').value = addr.houseNo || '';
    if ($('addrFloor')) $('addrFloor').value = addr.floorTower || '';
    if ($('addrStreet')) $('addrStreet').value = addr.street || '';
    if ($('addrLandmark')) $('addrLandmark').value = addr.landmark || '';
    if ($('addrCity')) $('addrCity').value = addr.city || state.store?.city || '';
    if ($('addrPincode')) $('addrPincode').value = normPincode(addr.pincode || state.store?.pincode || '');
    syncTypePills('checkoutAddrTypePills', 'addrType', addr.addressType || 'Home');
    if ($('addrInstructions')) $('addrInstructions').value = addr.instructions || '';
    if ($('addrLat')) $('addrLat').value = addr.lat ?? '';
    if ($('addrLng')) $('addrLng').value = addr.lng ?? '';
    updateGpsPinTag('checkoutAddrGpsTag', addr.lat, addr.lng);
    if ($('recSomeoneElse')) $('recSomeoneElse').checked = Boolean(addr.forSomeoneElse);
    if (addr.receiverName && $('recName')) $('recName').value = addr.receiverName;
    else if (state.user?.name && $('recName') && !$('recName').value) $('recName').value = state.user.name;
    if (addr.receiverPhone && $('recPhone')) $('recPhone').value = normIndianPhone(addr.receiverPhone);
    if (addr.altPhone && $('recAltPhone')) $('recAltPhone').value = normIndianPhone(addr.altPhone);
    if ($('saveNewAddrCheck')) $('saveNewAddrCheck').checked = false;
    $('saveNewAddrLabelWrap')?.classList.add('hidden');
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
      listEl.innerHTML = '<div class="addr-empty muted small">No saved addresses yet. Click <strong>+ Add Address</strong> above (or fill from GPS) to save one for 1-tap checkout.</div>';
      return;
    }

    listEl.innerHTML = addrs
      .map((a) => {
        const formatted = a.formattedAddress || formatAddressLine(a);
        const recPhoneFmt = formatIndianPhone(a.receiverPhone);
        const recLine = a.receiverName || recPhoneFmt
          ? `${a.forSomeoneElse ? 'Deliver to: ' : 'Receiver: '}${[a.receiverName, recPhoneFmt].filter(Boolean).join(' · ')}`
          : '';
        const hasGps = Number.isFinite(Number(a.lat)) && Number.isFinite(Number(a.lng)) && a.lat !== null && a.lng !== null;
        return `
        <div class="addr-card ${a.isDefault ? 'default' : ''}">
          <div class="addr-card-hd">
            <div class="addr-card-title">
              <strong>${esc(a.label || a.addressType || 'Address')}</strong>
              <span class="badge ${a.addressType === 'Work' ? 'b-blue' : a.addressType === 'Hostel' ? 'b-amber' : 'b-dark'}">${esc(a.addressType || 'Home')}</span>
              ${a.isDefault ? '<span class="badge b-green">Default</span>' : ''}
              ${a.forSomeoneElse ? '<span class="badge b-amber">Someone Else</span>' : ''}
              ${hasGps ? '<span class="badge b-auto">GPS Pinned</span>' : ''}
            </div>
          </div>
          <div class="addr-card-body">${esc(formatted)}${a.instructions ? `<br/><span class="muted small">Note: ${esc(a.instructions)}</span>` : ''}</div>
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
        toast(`Selected "${addr.label || addr.addressType}" for checkout.`, 'success');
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
          toast('Default delivery address updated.', 'success');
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
    if (!wrap || !picker) return;
    const addrs = state.addresses || [];
    if (!state.user || !addrs.length) {
      wrap.classList.add('hidden');
      picker.innerHTML = '';
      return;
    }
    wrap.classList.remove('hidden');
    picker.innerHTML = addrs
      .map((a) => {
        const isActive = state.selectedCheckoutAddrId === a.id;
        const summary = [a.houseNo, a.street || a.landmark, a.pincode].filter(Boolean).join(', ');
        return `
        <button class="saved-addr-chip ${isActive ? 'active' : ''}" data-pick-addr="${esc(a.id)}" type="button">
          <strong>${esc(a.label || a.addressType || 'Address')}${a.isDefault ? ' <span class="badge b-green">Default</span>' : ''}</strong>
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
    const item = (state.menu?.items || []).find((i) => i.skuId === $('bulkItemSelect').value);
    if (!item) return;
    $('bulkSizeSelect').innerHTML = (item.sizes || [])
      .map((s) => `<option value="${esc(s.sizeId)}" data-price="${Number(s.price || 0)}">${esc(s.name)} — ${inr(s.price)}</option>`)
      .join('');
    updateProfileBulkEstimate();
  }

  function updateProfileBulkEstimate() {
    const item = (state.menu?.items || []).find((i) => i.skuId === $('bulkItemSelect').value);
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
    const item = (state.menu?.items || []).find((i) => i.skuId === $('bulkItemSelect').value);
    const szOpt = $('bulkSizeSelect').selectedOptions[0];
    const qty = Math.max(2, Math.min(25, Number($('bulkQtyInput').value || 10)));
    if (!item || !szOpt) return toast('Connect a deliverable store location on the Order tab first.', 'error');

    const line = {
      skuId: item.skuId,
      name: item.name,
      menuType: item.menuType,
      sizeId: szOpt.value,
      sizeName: (item.sizes || []).find((s) => String(s.sizeId) === String(szOpt.value))?.name || 'Standard',
      crust: getCrustName(item.crusts?.[0]),
      quantity: 1,
      unitPrice: Number(szOpt.dataset.price || 0),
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
    if (isBulk) {
      sub = state.bulkDraftLegs.reduce(
        (sum, leg) => sum + leg.items.reduce((s, i) => s + i.unitPrice * i.quantity, 0),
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
      sub = state.cart.reduce((s, i) => s + i.unitPrice * i.quantity, 0);
      $('checkoutSlotsContainer').innerHTML = state.cart.length
        ? state.cart
            .map(
              (it, idx) => `
            <div class="slot-card cart-line-card">
              <div class="cart-line-info">
                <strong>${esc(it.name)}</strong>
                <small class="muted">${esc(it.sizeName)} · ${esc(it.crust)} (${inr(it.unitPrice)} ea)</small>
              </div>
              <div class="cart-line-right">
                <div class="cart-line-stepper" aria-label="Change quantity">
                  <button data-cart-dec="${idx}" type="button" aria-label="Decrease quantity">&minus;</button>
                  <span>${it.quantity}</span>
                  <button data-cart-inc="${idx}" type="button" aria-label="Increase quantity">+</button>
                </div>
                <strong>${inr(it.unitPrice * it.quantity)}</strong>
                <button class="btn btn-ghost btn-sm" data-rm-cart="${idx}" type="button" aria-label="Remove item">&times;</button>
              </div>
            </div>`
            )
            .join('')
        : '<div class="slot-card"><p class="muted small">Your cart is empty. Add items from the Order tab.</p></div>';

      const syncCartViews = () => {
        updateCartBadge();
        if (state.store?.deliverable) renderStoreAndMenu();
        renderCheckoutModal();
      };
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

    const taxes = Math.round(sub * 0.05 * 100) / 100;
    const total = Math.round((sub + taxes) * 100) / 100;
    $('billSubtotal').textContent = inr2(sub);
    $('billTaxes').textContent = inr2(taxes);
    $('billTotal').textContent = inr2(total);
    $('checkoutWalletLabel').textContent = `Balance: ${inr2(state.walletBalance)}`;
    if (state.user && !$('recName').value) $('recName').value = state.user.name;
    if (state.store?.city && !$('addrCity').value) $('addrCity').value = state.store.city;
    if (state.store?.pincode && !$('addrPincode').value) $('addrPincode').value = normPincode(state.store.pincode);
    syncTypePills('checkoutAddrTypePills', 'addrType', $('addrType')?.value || 'Home');
    updateSomeoneElseUI('checkout');
    updateAddressPreview('checkout');
  }

  async function submitOrder() {
    if (!state.user) {
      openModal('authModal');
      return toast('Sign in with Google first to place your order.', 'info');
    }
    const isBulk = Boolean(state.bulkDraftLegs?.length);
    const legsInput = isBulk
      ? state.bulkDraftLegs
      : state.cart.length
      ? [{ label: 'Order', items: state.cart }]
      : [];
    if (!legsInput.length) return toast('Add at least one item first.', 'error');

    const rawLat = $('addrLat')?.value;
    const rawLng = $('addrLng')?.value;
    const addr = {
      houseNo: cleanAddrText($('addrHouse').value, 120),
      floorTower: cleanAddrText($('addrFloor').value, 80),
      street: cleanAddrText($('addrStreet').value, 140),
      landmark: cleanAddrText($('addrLandmark').value, 140),
      city: cleanAddrText($('addrCity').value, 80),
      pincode: normPincode($('addrPincode').value),
      addressType: $('addrType').value || 'Home',
      instructions: cleanAddrText($('addrInstructions').value, 200),
      lat: rawLat !== '' && rawLat !== undefined ? Number(rawLat) : null,
      lng: rawLng !== '' && rawLng !== undefined ? Number(rawLng) : null
    };
    const receiver = {
      forSomeoneElse: $('recSomeoneElse').checked,
      name: cleanAddrText($('recName').value, 80),
      phone: normIndianPhone($('recPhone').value),
      altPhone: normIndianPhone($('recAltPhone').value)
    };
    $('addrPincode').value = addr.pincode;
    $('recPhone').value = receiver.phone;
    $('recAltPhone').value = receiver.altPhone;

    const checkoutIdMap = {
      houseNo: 'addrHouse',
      landmark: 'addrLandmark',
      city: 'addrCity',
      pincode: 'addrPincode',
      receiverName: 'recName',
      receiverPhone: 'recPhone',
      altPhone: 'recAltPhone'
    };
    const v = validateAddressFormFields(
      {
        ...addr,
        forSomeoneElse: receiver.forSomeoneElse,
        receiverName: receiver.name,
        receiverPhone: receiver.phone,
        altPhone: receiver.altPhone
      },
      checkoutIdMap,
      { requireReceiver: true }
    );
    if (!v.ok) return toast(v.firstError, 'error');

    const payMethod = document.querySelector('input[name="payMethod"]:checked')?.value || 'qr_direct';
    const shouldSaveAddr = Boolean($('saveNewAddrCheck')?.checked);
    const saveLabel = cleanAddrText($('saveNewAddrLabel')?.value || '', 40) || addr.addressType || 'Saved Address';
    const payload = {
      storeId: state.store?.storeId,
      orderKind: isBulk ? 'bulk' : 'single',
      paymentMethod: payMethod,
      address: addr,
      receiver,
      legsInput
    };

    try {
      $('placeOrderSubmitBtn').disabled = true;
      const data = await api('/api/orders', { method: 'POST', body: payload });
      if (shouldSaveAddr) {
        try {
          const saved = await api('/api/profile/addresses', {
            method: 'POST',
            body: {
              ...addr,
              label: saveLabel,
              receiverName: receiver.name,
              receiverPhone: receiver.phone,
              altPhone: receiver.altPhone,
              forSomeoneElse: receiver.forSomeoneElse,
              isDefault: state.addresses.length === 0
            }
          });
          state.addresses = saved.addresses || state.addresses;
          if (saved.address?.id) state.selectedCheckoutAddrId = saved.address.id;
          if ($('saveNewAddrCheck')) $('saveNewAddrCheck').checked = false;
          if ($('saveNewAddrLabel')) $('saveNewAddrLabel').value = '';
          $('saveNewAddrLabelWrap')?.classList.add('hidden');
          renderProfileAddresses();
          renderCheckoutSavedAddresses();
          toast(`Address saved as "${saveLabel}"`, 'success');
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
      }
      closeModal('checkoutModal');

      if (data.qr) {
        $('orderQrCodeLabel').textContent = `Order ${data.order.orderCode}`;
        $('orderQrImg').src = data.qr.qrDataUrl;
        $('orderQrAmount').textContent = inr2(data.order.grandTotal);
        $('orderQrPayee').textContent = `UPI: ${data.qr.upiId} (${data.qr.upiName})`;
        $('orderProofOrderId').value = data.order.id;
        $('orderProofUtr').value = '';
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
      toast(err.message, 'error');
    } finally {
      $('placeOrderSubmitBtn').disabled = false;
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

  // ---------- Track Orders ----------
  async function loadUserOrders() {
    if (!state.user) {
      $('userOrdersList').innerHTML =
        '<div class="surface"><p class="muted">Sign in with Google to track your live orders and rider contact numbers.</p></div>';
      return;
    }
    try {
      const data = await api('/api/orders/my');
      const orders = data.orders || [];
      if (!orders.length) {
        $('userOrdersList').innerHTML =
          '<div class="surface"><p class="muted">No orders yet. Pick your delivery location on the <strong>Order</strong> tab to begin.</p></div>';
        return;
      }
      $('userOrdersList').innerHTML = orders
        .map(
          (o) => `
        <div class="order-card">
          <div class="row-between">
            <div>
              <strong style="font-size:15px">${esc(o.orderCode)}</strong>
              ${o.type === 'bulk' ? `<span class="badge b-dark">BULK · ${o.bundleCount || o.batchSize}</span>` : ''}
              ${statusBadge(o.status)}
              <div class="muted small mt-8">${fmtTime(o.createdAt)} · ${esc(o.store?.name || '')}</div>
            </div>
            <div style="text-align:right">
              <div class="price">${inr2(o.grandTotal)}</div>
              <small class="muted">Payment: ${esc(o.paymentStatus)}</small>
            </div>
          </div>
          <div class="order-meta">
            <div><strong>Deliver To</strong><br/>${esc(o.address.houseNo)} ${esc(o.address.floorTower)}, ${esc(o.address.landmark)}, ${esc(o.address.city)} - ${esc(o.address.pincode)}</div>
            <div><strong>Receiver</strong><br/>${esc(o.receiver.name)} · ${esc(o.receiver.phone)} ${o.receiver.forSomeoneElse ? '<span class="badge b-blue">Someone Else</span>' : ''}</div>
            <div><strong>Status</strong><br/>${o.cancellationReason ? `<span style="color:var(--red);font-weight:700">Cancelled: ${esc(o.cancellationReason)}</span>` : o.etaMinutes ? `ETA ${o.etaMinutes} min` : esc(o.status)}</div>
          </div>
          <div class="legs-grid">
            ${(o.legs || [])
              .map(
                (l) => `
              <div class="leg-card">
                <div class="row-between"><strong>${esc(l.label)}</strong>${statusBadge(l.status)}</div>
                ${stepProgressBar(l.status)}
                <div class="muted">${esc((l.items || []).map((i) => `${i.quantity}× ${i.name}`).join(', '))}</div>
                <div>${esc(l.stepLabel || '')}</div>
                ${l.dominosOrderId ? `<div>Order #: <code>#${esc(l.dominosOrderId)}</code></div>` : ''}
                ${l.riderPhone ? `<div class="rider-card"><span>${esc(l.riderName || 'Delivery Partner')}</span><a href="tel:${esc(l.riderPhone)}">${esc(l.riderPhone)}</a></div>` : ''}
                ${l.mapUrl ? `<a class="btn btn-outline btn-sm" href="${esc(l.mapUrl)}" target="_blank" rel="noopener">Live Map Tracking</a>` : ''}
              </div>`
              )
              .join('')}
          </div>
        </div>`
        )
        .join('');
    } catch (err) {
      toast(err.message, 'error');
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

  async function loadAdminOverview() {
    try {
      const data = await api('/api/admin/overview');
      const m = data.metrics;
      const rl = data.rateLimit;
      $('adminKpiRow').innerHTML = [
        ['Orders', m.totalOrders],
        ['Pending Pay', m.pendingPayments],
        ['Legs Placed', `${m.placedLegs}/${m.totalLegs}`],
        ['Live Sessions', `${m.activeAccounts}/${m.totalAccounts}`],
        ['Hidden Promos', m.activePromos],
        ['GC Vault', inr(m.availableGiftBalance)],
        ['Requests', `${rl.dailyRequestsUsed}/${rl.dailyRequestsLimit}`],
        ['Open Tickets', m.openSupportThreads]
      ]
        .map(([lbl, val]) => `<div class="kpi-card"><small>${esc(lbl)}</small><strong>${esc(val)}</strong></div>`)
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
              <span class="badge ${c.status === 'healthy' ? 'b-green' : c.status === 'error' ? 'b-red' : 'b-amber'}">${esc(c.status)}</span>
            </div>
            <div class="muted small">${esc(c.detail)}</div>
          </div>`
        )
        .join('');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function loadAdminAccounts() {
    try {
      const data = await api('/api/admin/accounts');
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
      $('runnerAccountSelect').innerHTML =
        `<option value="">(No session)</option>` +
        accs.map((a) => `<option value="${esc(a.id)}">${esc(a.label)} — ${esc(a.phone)}</option>`).join('');
      if (!accs.length) {
        $('adminAccountsBody').innerHTML =
          '<tr><td colspan="7" class="muted">No real sessions saved yet. Send an OTP above to add one.</td></tr>';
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
          const metaPills = [
            a.cartIdPreview ? `<span class="acc-meta-pill" title="Captured Domino's cartId">cart:${esc(a.cartIdPreview)}</span>` : '',
            a.selectedStoreName ? `<span class="acc-meta-pill" title="Bound delivery store">${esc(a.selectedStoreName)}</span>` : '',
            Number(a.walletBalance) > 0 ? `<span class="acc-meta-pill" title="Domino's Wallet">₹${Number(a.walletBalance).toFixed(0)}</span>` : '',
            Number(a.loyaltyPoints) > 0 ? `<span class="acc-meta-pill" title="Domino's Loyalty Points">${Number(a.loyaltyPoints)} pts</span>` : ''
          ].filter(Boolean).join('');
          return `<tr>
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
            <td>${statusBadge(a.status)}</td>
            <td>${a.ordersToday}/${a.dailyOrderCap}</td>
            <td>
              <div class="btn-row">
                <button class="btn btn-outline btn-sm" data-otp-send="${esc(a.id)}" type="button">Send OTP</button>
                <button class="btn btn-outline btn-sm" data-otp-verify="${esc(a.id)}" data-otp-phone="${esc(a.phone)}" type="button">Verify</button>
                <button class="btn btn-cobalt btn-sm" data-acc-detect="${esc(a.id)}" type="button" ${a.hasSession ? '' : 'disabled'}>Auto-Detect</button>
                <button class="btn btn-outline btn-sm" data-acc-refresh="${esc(a.id)}" type="button">Refresh</button>
                <button class="btn btn-outline btn-sm" data-acc-close="${esc(a.id)}" type="button">Close</button>
                <button class="btn btn-ghost btn-sm" data-acc-logout="${esc(a.id)}" type="button">Logout</button>
                <button class="btn btn-danger btn-sm" data-acc-del="${esc(a.id)}" type="button">&times;</button>
              </div>
            </td>
          </tr>`;
        })
        .join('');

      $('adminAccountsBody')
        .querySelectorAll('[data-acc-detect]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            try {
              b.disabled = true;
              b.textContent = 'Checking…';
              const r = await api(`/api/admin/accounts/${b.dataset.accDetect}/detect-category`, { method: 'POST' });
              toast(`Auto-detected as ${String(r.category).toUpperCase()} (${r.classification?.reason || 'done'})`, 'success');
              loadAdminAccounts();
            } catch (err) {
              toast(err.message, 'error');
              loadAdminAccounts();
            }
          })
        );

      $('adminAccountsBody')
        .querySelectorAll('[data-otp-send]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            try {
              const r = await api(`/api/admin/accounts/${b.dataset.otpSend}/otp-send`, { method: 'POST' });
              hideOtpTrace();
              toast(r.message || 'Live SMS OTP sent!', 'success');
              $('otpModalAccId').value = b.dataset.otpSend;
              $('otpModalPhone').textContent = r.account?.phone || 'mobile';
              $('otpModalCode').value = '';
              openModal('otpVerifyModal');
              loadAdminAccounts();
            } catch (err) {
              const needsProxy = [403, 407].includes(err.status) || ['CLOUDFRONT_BLOCKED', 'PROXY_AUTH_FAILED', 'INVALID_PROXY_URL', 'PROXY_UNREACHABLE'].includes(err.data?.code) || String(err.message).includes('403');
              showOtpTrace(`HTTP ${err.status || 'ERR'} · ${err.message}`, needsProxy);
              toast(err.message, 'error');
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
            try {
              await api(`/api/admin/accounts/${b.dataset.accRefresh}/refresh`, { method: 'POST' });
              toast('Session refreshed.', 'success');
              loadAdminAccounts();
            } catch (err) {
              toast(err.message, 'error');
            }
          })
        );
      $('adminAccountsBody')
        .querySelectorAll('[data-acc-close]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            try {
              await api(`/api/admin/accounts/${b.dataset.accClose}/close`, { method: 'POST' });
              toast('Session handle closed.');
              loadAdminAccounts();
            } catch (err) {
              toast(err.message, 'error');
            }
          })
        );
      $('adminAccountsBody')
        .querySelectorAll('[data-acc-logout]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            try {
              await api(`/api/admin/accounts/${b.dataset.accLogout}/logout`, { method: 'POST' });
              toast('Account logged out & cleared.');
              loadAdminAccounts();
            } catch (err) {
              toast(err.message, 'error');
            }
          })
        );
      $('adminAccountsBody')
        .querySelectorAll('[data-acc-del]')
        .forEach((b) =>
          b.addEventListener('click', async () => {
            try {
              await api(`/api/admin/accounts/${b.dataset.accDel}`, { method: 'DELETE' });
              loadAdminAccounts();
              loadAdminOverview();
            } catch (err) {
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
      const data = await api('/api/admin/orders');
      const orders = data.orders || [];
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
              .map(
                (l) => `
              <div class="leg-card">
                <div class="row-between"><strong>${esc(l.label)}</strong>${statusBadge(l.status)}</div>
                ${stepProgressBar(l.status)}
                <div class="muted">${esc((l.items || []).map((i) => `${i.quantity}× ${i.name}`).join(', '))}</div>
                <div class="secret-box">
                  SESSION: ${esc(l.assignedAccountLabel || 'unassigned')} [${esc(l.assignedAccountCategory || l.preferredCategory)}]<br/>
                  PROMO: ${esc(l.hiddenPromoCode || 'none')} (-${inr(l.hiddenPromoDiscount || 0)}) · GC: ${l.hiddenGiftCardCode ? `****${esc(l.hiddenGiftCardCode.slice(-4))} (${inr(l.hiddenGiftCardAmount)})` : 'none'}
                </div>
                ${l.dominosOrderId ? `<div>Domino's ID: <code>#${esc(l.dominosOrderId)}</code></div>` : ''}
                ${l.riderPhone ? `<div class="rider-card"><span>${esc(l.riderName || 'Rider')}</span><span>${esc(l.riderPhone)}</span></div>` : ''}
                <button class="btn btn-outline btn-sm" data-retry-order="${esc(o.id)}" data-retry-leg="${esc(l.id)}" type="button" ${l.dominosOrderId || ['DELIVERED', 'CANCELLED'].includes(l.status) ? 'disabled' : ''}>Retry w/ Fresh Session</button>
              </div>`
              )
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
        ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Store</th><th>Source</th><th>Available</th><th>Auto-Removed</th><th>Synced</th></tr></thead><tbody>${stores
            .map(
              (s) => `<tr>
                <td><strong>${esc(s.storeName || s.storeId)}</strong></td>
                <td>${statusBadge(s.source)}</td>
                <td>${s.availableCount}</td>
                <td>${(s.removedUnavailable || []).map((r) => esc(r.name)).join(', ') || 'None'}</td>
                <td>${fmtTime(s.syncedAt)}</td>
              </tr>`
            )
            .join('')}</tbody></table></div><p class="mt-8">Cached product images: <strong>${(data.capturedImages || []).length}</strong></p>`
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
                  <button class="btn btn-outline btn-sm" data-gc-check="${esc(g.id)}" type="button">Check</button>
                  <button class="btn btn-danger btn-sm" data-gc-del="${esc(g.id)}" type="button">&times;</button>
                </div></td>
              </tr>`
            )
            .join('')
        : '<tr><td colspan="7" class="muted">No gift cards added yet.</td></tr>';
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

    $('liveStateRetryBtn').addEventListener('click', () => {
      if (state.lastResolvePayload?.lat !== undefined) resolveLocation(state.lastResolvePayload);
      else requestGpsLocation();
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
    $('menuSearchInput').addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      renderStoreAndMenu();
    });

    $('custSizeSelect').addEventListener('change', updateCustomizerPrice);
    $('custCrustSelect').addEventListener('change', updateCustomizerPrice);
    $('custQtyInput').addEventListener('input', updateCustomizerPrice);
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
    $('syncRefreshBtn')?.addEventListener('click', () => {
      const target = state.lastResolvePayload || (state.store?.storeId ? { searchQuery: state.store.storeId } : null);
      if (target) resolveLocation(target, true);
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
    $('refreshOrdersBtn').addEventListener('click', loadUserOrders);

    // Profile, My Addresses Book & Checkout Address Formatting/Validation
    const profAddrIdMap = {
      houseNo: 'profHouse',
      landmark: 'profLandmark',
      city: 'profCity',
      pincode: 'profPincode',
      receiverName: 'profRecName',
      receiverPhone: 'profRecPhone'
    };
    const checkoutAddrIdMap = {
      houseNo: 'addrHouse',
      landmark: 'addrLandmark',
      city: 'addrCity',
      pincode: 'addrPincode',
      receiverName: 'recName',
      receiverPhone: 'recPhone',
      altPhone: 'recAltPhone'
    };

    $('profileNameForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.user) return openModal('authModal');
      const name = cleanAddrText($('profName').value, 80);
      const phone = normIndianPhone($('profPhone').value);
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

    // Address Type pill groups (Profile & Checkout)
    const bindTypePills = (pillsId, selectId, mode) => {
      const container = $(pillsId);
      if (!container) return;
      container.querySelectorAll('.type-pill').forEach((btn) => {
        btn.addEventListener('click', () => {
          syncTypePills(pillsId, selectId, btn.dataset.typeVal);
          if (mode === 'profile' && !$('profAddrLabel').value.trim()) {
            $('profAddrLabel').placeholder = `e.g. ${btn.dataset.typeVal}`;
          }
          updateAddressPreview(mode);
        });
      });
    };
    bindTypePills('profAddrTypePills', 'profAddrType', 'profile');
    bindTypePills('checkoutAddrTypePills', 'addrType', 'checkout');

    // Someone-else toggles & Save-new-address label reveal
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
    $('saveNewAddrCheck')?.addEventListener('change', () => {
      const on = $('saveNewAddrCheck').checked;
      $('saveNewAddrLabelWrap')?.classList.toggle('hidden', !on);
      if (on && $('saveNewAddrLabel') && !$('saveNewAddrLabel').value) {
        $('saveNewAddrLabel').value = $('addrType')?.value || 'Home';
      }
    });

    // Live phone / pincode sanitizers, preview updates & clear-on-type errors
    ['profPhone', 'profRecPhone', 'recPhone', 'recAltPhone'].forEach((id) => {
      $(id)?.addEventListener('input', () => {
        const cleaned = normIndianPhone($(id).value);
        if ($(id).value !== cleaned) $(id).value = cleaned;
        setFieldError(id, '');
      });
    });
    ['profPincode', 'addrPincode'].forEach((id) => {
      $(id)?.addEventListener('input', () => {
        const cleaned = normPincode($(id).value);
        if ($(id).value !== cleaned) $(id).value = cleaned;
        setFieldError(id, '');
      });
    });
    ['profHouse', 'profFloor', 'profStreet', 'profLandmark', 'profCity', 'profPincode', 'profInstructions', 'profRecName', 'profRecPhone'].forEach((id) => {
      $(id)?.addEventListener('input', () => {
        setFieldError(id, '');
        updateAddressPreview('profile');
      });
    });
    ['addrHouse', 'addrFloor', 'addrStreet', 'addrLandmark', 'addrCity', 'addrPincode', 'addrInstructions', 'recName', 'recPhone', 'recAltPhone'].forEach((id) => {
      $(id)?.addEventListener('input', () => {
        setFieldError(id, '');
        updateAddressPreview('checkout');
      });
    });

    // Profile & Checkout GPS autofill buttons
    $('addAddressToggleBtn').addEventListener('click', () => openAddressEditor(null));
    $('addrCancelEditBtn').addEventListener('click', () => resetAddressEditor());
    $('addrFillGpsBtn').addEventListener('click', () =>
      fillAddressFromGps(
        $('addrFillGpsBtn'),
        { street: 'profStreet', city: 'profCity', pincode: 'profPincode', landmark: 'profLandmark', lat: 'profAddrLat', lng: 'profAddrLng', gpsTag: 'profAddrGpsTag' },
        'profile'
      )
    );
    $('checkoutFillGpsBtn')?.addEventListener('click', () =>
      fillAddressFromGps(
        $('checkoutFillGpsBtn'),
        { street: 'addrStreet', city: 'addrCity', pincode: 'addrPincode', landmark: 'addrLandmark', lat: 'addrLat', lng: 'addrLng', gpsTag: 'checkoutAddrGpsTag' },
        'checkout'
      )
    );

    $('addressEditorForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.user) return openModal('authModal');
      const editId = $('editAddrId').value.trim();
      const rawLat = $('profAddrLat')?.value;
      const rawLng = $('profAddrLng')?.value;
      const body = {
        label: cleanAddrText($('profAddrLabel').value, 40) || $('profAddrType').value,
        addressType: $('profAddrType').value || 'Home',
        houseNo: cleanAddrText($('profHouse').value, 120),
        floorTower: cleanAddrText($('profFloor').value, 80),
        street: cleanAddrText($('profStreet').value, 140),
        landmark: cleanAddrText($('profLandmark').value, 140),
        city: cleanAddrText($('profCity').value, 80),
        pincode: normPincode($('profPincode').value),
        instructions: cleanAddrText($('profInstructions').value, 200),
        forSomeoneElse: $('profForSomeoneElse').checked,
        receiverName: cleanAddrText($('profRecName').value, 80),
        receiverPhone: normIndianPhone($('profRecPhone').value),
        lat: rawLat !== '' && rawLat !== undefined ? Number(rawLat) : null,
        lng: rawLng !== '' && rawLng !== undefined ? Number(rawLng) : null,
        isDefault: $('profAddrDefault').checked
      };
      $('profPincode').value = body.pincode;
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

    $('closeIdleSessionsBtn').addEventListener('click', async () => {
      try {
        const r = await api('/api/admin/accounts/close-idle', { method: 'POST' });
        toast(`Closed ${r.closedNow} idle session(s)${r.mcpTransportClosed ? ' + MCP transport' : ''}.`, 'success');
        loadAdminAccounts();
        loadAdminHealthCheck();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    $('checkAllSessionsBtn').addEventListener('click', async () => {
      try {
        const r = await api('/api/admin/accounts/health-check', { method: 'POST' });
        toast(`Checked ${r.report.length} session(s) live.`, 'success');
        loadAdminAccounts();
      } catch (err) {
        toast(err.message, 'error');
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
    bindEvents();
    try {
      const saved = JSON.parse(localStorage.getItem('sdo_last_loc') || 'null');
      if (saved && saved.lat !== null && saved.lng !== null && Number.isFinite(Number(saved.lat)) && Number.isFinite(Number(saved.lng))) {
        state.lastResolvePayload = { lat: Number(saved.lat), lng: Number(saved.lng) };
        showGeoReadout({
          name: saved.label || 'Last detected location',
          pincode: saved.pincode || '',
          lat: Number(saved.lat),
          lng: Number(saved.lng)
        });
      }
    } catch {
      // ignore invalid saved location
    }
    await loadSession();
    try {
      const h = await api('/api/health');
      const isAdmin = Boolean(state.user?.isAdmin);
      if (h.activeSessions > 0) {
        $('syncLed').className = 'status-led';
        $('syncChip').className = 'sync-chip';
        $('syncChip').textContent = h.proxyEnabled ? 'Ready · Proxy MCP' : 'Ready · Live MCP';
        setConnBadge('READY', true);
        if (state.lastResolvePayload?.lat !== undefined) {
          resolveLocation(state.lastResolvePayload, false);
        }
      } else {
        $('syncLed').className = 'status-led warn';
        $('syncChip').className = 'sync-chip warn';
        $('syncChip').textContent = isAdmin ? 'Add OTP Session' : 'Sync Paused';
        setConnBadge(isAdmin ? 'ADD OTP' : 'OFFLINE', false);
        if (isAdmin && h.ephemeralDisk) {
          toast('Note: Render free disk resets saved OTP sessions on every deploy. Re-verify OTP or mount DATA_DIR.', 'info');
        }
      }
    } catch {
      setConnBadge('OFFLINE', false);
    }

    setInterval(() => {
      if (!document.hidden && state.store?.deliverable && state.store?.storeId) {
        resolveLocation(state.lastResolvePayload || { searchQuery: state.store.storeId }, true);
      }
    }, 180_000);
  }

  init();
})();
