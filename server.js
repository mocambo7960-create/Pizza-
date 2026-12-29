import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import multer from 'multer';
import QRCode from 'qrcode';
import { store, uid, UPLOAD_DIR, IS_EPHEMERAL_RENDER } from './server/store.js';
import {
  proxiedFetch,
  isAllowedImageUrl,
  checkSupportRateLimit,
  getRateLimitSnapshot,
  getSpeedTelemetry,
  resetSpeedTelemetry,
  getRecommendedDispatchTuning,
  maskProxyUrl,
  resetProxyAgent
} from './server/proxy.js';
import { searchIndiaPlaces, reverseGeocodeIndia, toValidCoord, hasValidCoords } from './server/geocoder.js';
import {
  probeConnection,
  getLastProbeResult,
  callDominosTool,
  resolveStoreLive,
  syncLiveMenuForStore,
  getCachedMenuForKey,
  normalizeIndianMobile,
  captureAndCacheMenuImages,
  cacheImageFromUrl,
  makeSafeSkuFileBase,
  findCachedImageFile,
  CATALOG_IMG_DIR,
  closeMcpTransportSession,
  purgeSessionRuntimeCaches,
  getAutoSyncStatus,
  startMenuAutoSyncScheduler,
  runGiftCardAdapter,
  runLogoutAdapter,
  getLiveToolsSpec,
  hasLiveToolsSchema,
  getMcpDebugLog,
  getToolDebugInfo,
  sendOrVerifyOtpSmart,
  classifyAccountLive,
  assessOtpResponse,
  deepFindValue,
  isSessionAuthError,
  isMcpTransportSessionError,
  getSessionRouterStats,
  MCP_TOOLS_SPEC
} from './server/dominosClient.js';
import {
  engineEvents,
  dispatchOrderBatch,
  pauseBatch,
  retryLeg,
  buildCartForLeg,
  applyManualGiftCardToLeg,
  syncLiveOrderTracking,
  isBatchActive,
  getEngineTelemetry,
  closeIdleAccountSessions
} from './server/bulkEngine.js';
import { normalizeLiveMcpMenu, normalizeDominosImageUrl } from './server/catalog.js';

const app = express();
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const SIGN_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

app.use(express.json({ limit: '4mb' }));
app.use(express.static(path.resolve(process.cwd(), 'public')));
app.use('/uploads', express.static(UPLOAD_DIR));
app.use('/catalog-images', express.static(CATALOG_IMG_DIR, { maxAge: '7d', immutable: false }));

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '.png').toLowerCase().replace(/[^.a-z0-9]/g, '') || '.png';
    cb(null, `${Date.now()}_${crypto.randomBytes(5).toString('hex')}${ext}`);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 4 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ok = /^image\/(png|jpe?g|webp|gif)$/i.test(file.mimetype);
    cb(ok ? null : new Error('Only PNG, JPEG, WebP, or GIF images are allowed.'), ok);
  }
});

function signUserToken(userId) {
  const payload = Buffer.from(JSON.stringify({ uid: userId, iat: Date.now() })).toString('base64url');
  const sig = crypto.createHmac('sha256', SIGN_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyUserToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', SIGN_SECRET).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return store.state.users.find((u) => u.id === data.uid) || null;
  } catch {
    return null;
  }
}

function getAuthUser(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) {
    const u = verifyUserToken(auth.slice(7).trim());
    if (u) return u;
  }
  const cookie = req.headers.cookie || '';
  const match = cookie.match(/(?:^|;\s*)sdo_session=([^;]+)/);
  if (match) return verifyUserToken(decodeURIComponent(match[1]));
  if (req.query?.token) return verifyUserToken(String(req.query.token));
  return null;
}

function isUserAdmin(user) {
  if (!user) return false;
  return user.role === 'admin' || (store.state.settings.adminEmails || []).includes(user.email.toLowerCase());
}

function requireAuth(req, res, next) {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ error: 'Please sign in with Google to continue.' });
  req.user = user;
  next();
}

function requireAdmin(req, res, next) {
  const user = getAuthUser(req);
  if (!user) return res.status(401).json({ error: 'Sign in required.' });
  if (!isUserAdmin(user)) return res.status(403).json({ error: 'Admin access required.' });
  req.user = user;
  next();
}

function buildUpiUri(amount, note = "S Domino's Ordering") {
  const { upiId, upiName } = store.state.settings;
  if (!upiId) throw new Error('Merchant UPI ID is not configured yet. Admin must set it in Admin Panel → Wallet & QR.');
  const params = new URLSearchParams({
    pa: upiId,
    pn: upiName || "S Domino's Ordering",
    am: Number(amount).toFixed(2),
    cu: 'INR',
    tn: String(note).slice(0, 60)
  });
  return `upi://pay?${params.toString()}`;
}

async function generateQrDataUrl(amount, note) {
  const uri = buildUpiUri(amount, note);
  const qrDataUrl = await QRCode.toDataURL(uri, {
    width: 260,
    margin: 2,
    color: { dark: '#0B1E36', light: '#FFFFFF' }
  });
  return { uri, qrDataUrl, upiId: store.state.settings.upiId, upiName: store.state.settings.upiName };
}

function computeOrderTotals(rawItems, menuData) {
  const menuMap = new Map((menuData?.items || []).map((i) => [String(i.skuId), i]));
  const normalized = [];
  const priceChanges = [];
  let subtotal = 0;
  let subtotalMrp = 0;

  for (const line of Array.isArray(rawItems) ? rawItems : []) {
    const qty = Math.max(1, Math.min(20, Math.round(Number(line?.quantity || 1))));
    const catalogItem = menuMap.get(String(line?.skuId || ''));
    if (!catalogItem) {
      const err = new Error(`Item "${line?.name || line?.skuId || 'Unknown'}" is not available in the live store menu.`);
      err.code = 'ITEM_UNAVAILABLE';
      throw err;
    }
    const sizes = Array.isArray(catalogItem.sizes) && catalogItem.sizes.length
      ? catalogItem.sizes
      : [{
          sizeId: '2',
          name: 'Standard',
          price: Number(catalogItem.basePrice || 0),
          mrp: Number(catalogItem.baseMrp || catalogItem.basePrice || 0),
          skuId: catalogItem.skuId,
          crusts: catalogItem.crusts || []
        }];
    const sizeObj = sizes.find((s) => String(s.sizeId) === String(line?.sizeId)) || sizes[0];
    const crustPool = Array.isArray(sizeObj?.crusts) && sizeObj.crusts.length ? sizeObj.crusts : catalogItem.crusts || [];
    const crustObj = crustPool.find((c) => (typeof c === 'string' ? c : c.name) === line?.crust) || crustPool[0] || null;
    const crustName = typeof crustObj === 'string' ? crustObj : crustObj?.name || '';
    const crustPrice = typeof crustObj === 'object' ? Number(crustObj?.price || 0) : 0;

    // Server-validated toppings (zero client-trusted prices, deduped by skuId)
    const allowedToppings = new Map((catalogItem.toppings || []).map((t) => [String(t.skuId), t]));
    const topSeen = new Set();
    const toppings = [];
    let toppingsPrice = 0;
    for (const rawTop of Array.isArray(line?.toppings) ? line.toppings.slice(0, 12) : []) {
      const tid = String(rawTop?.skuId || '').trim();
      if (!tid || topSeen.has(tid)) continue;
      const catTop = allowedToppings.get(tid);
      if (!catTop) continue;
      topSeen.add(tid);
      const tQty = Math.max(1, Math.min(5, Math.round(Number(rawTop?.quantity || 1))));
      const tPrice = Number(catTop.price || 0);
      toppingsPrice += tPrice * tQty;
      toppings.push({ skuId: String(catTop.skuId), name: catTop.name, price: tPrice, quantity: tQty });
    }

    // Server-validated combo childItems + required combo group enforcement
    const groupList = Array.isArray(catalogItem.comboGroups) ? catalogItem.comboGroups : [];
    const groupMap = new Map(groupList.map((g) => [String(g.groupId), g]));
    const childItems = [];
    let comboExtraPrice = 0;
    for (const rawCh of Array.isArray(line?.childItems) ? line.childItems.slice(0, 16) : []) {
      const grp = groupMap.get(String(rawCh?.groupId || ''));
      if (!grp) continue;
      const opt = (grp.options || []).find((o) => String(o.skuId) === String(rawCh?.skuId || ''));
      if (!opt) continue;
      const cQty = Math.max(1, Math.min(5, Math.round(Number(rawCh?.quantity || 1))));
      const cPrice = Number(opt.price || 0);
      comboExtraPrice += cPrice * cQty;
      childItems.push({ groupId: String(grp.groupId), skuId: String(opt.skuId), name: opt.name, quantity: cQty, price: cPrice });
    }
    for (const grp of groupList) {
      if (Number(grp.minSelect || 0) > 0 && Array.isArray(grp.options) && grp.options.length) {
        const pickedCount = childItems.filter((ch) => ch.groupId === String(grp.groupId)).reduce((s, ch) => s + ch.quantity, 0);
        if (pickedCount < Number(grp.minSelect)) {
          const err = new Error(`Please select a required option for "${grp.name}" in "${catalogItem.name}".`);
          err.code = 'COMBO_SELECTION_REQUIRED';
          throw err;
        }
      }
    }

    const variantSkuId = String((typeof crustObj === 'object' && crustObj?.skuId) || sizeObj?.skuId || catalogItem.skuId);
    const resolvedSizeId = String((typeof crustObj === 'object' && crustObj?.sizeId) || sizeObj?.sizeId || '2');
    const baseSizeSell = Number(sizeObj?.price ?? catalogItem.basePrice ?? 0);
    const sizeMrp = Number(sizeObj?.mrp || baseSizeSell || 0);
    const extras = crustPrice + toppingsPrice + comboExtraPrice;
    const unitPrice = Math.round((baseSizeSell + extras) * 100) / 100;
    if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
      const err = new Error(`Item "${catalogItem.name}" has no valid live price right now. Refresh the menu and try again.`);
      err.code = 'INVALID_PRICE';
      throw err;
    }
    const unitMrp = Math.round((Math.max(sizeMrp, baseSizeSell) + extras) * 100) / 100;
    const clientUnitPrice = Number(line?.unitPrice);
    if (Number.isFinite(clientUnitPrice) && clientUnitPrice > 0 && Math.abs(clientUnitPrice - unitPrice) > 0.01) {
      priceChanges.push({
        skuId: catalogItem.skuId,
        name: catalogItem.name,
        oldPrice: Math.round(clientUnitPrice * 100) / 100,
        newPrice: unitPrice
      });
    }
    const lineTotal = Math.round(unitPrice * qty * 100) / 100;
    const lineMrp = Math.round(unitMrp * qty * 100) / 100;
    const lineSavings = Math.max(0, Math.round((lineMrp - lineTotal) * 100) / 100);
    subtotal += lineTotal;
    subtotalMrp += lineMrp;
    normalized.push({
      skuId: catalogItem.skuId,
      variantSkuId,
      name: catalogItem.name,
      menuType: catalogItem.menuType || 'MAIN',
      sizeId: resolvedSizeId,
      sizeName: sizeObj?.name || 'Standard',
      crust: crustName,
      crustPrice,
      toppings,
      childItems,
      quantity: qty,
      unitPrice,
      unitMrp,
      lineTotal,
      lineMrp,
      lineSavings,
      image: catalogItem.image
    });
  }

  subtotal = Math.round(subtotal * 100) / 100;
  subtotalMrp = Math.round(subtotalMrp * 100) / 100;
  const totalSavings = Math.max(0, Math.round((subtotalMrp - subtotal) * 100) / 100);
  const taxes = Math.round(subtotal * 0.05 * 100) / 100;
  const payableTotal = Math.round((subtotal + taxes) * 100) / 100;
  return { items: normalized, subtotal, subtotalMrp, totalSavings, taxes, payableTotal, priceChanges };
}

// ---------- Health & SSE ----------
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    proxyEnabled: Boolean(store.state.settings.proxyEnabled && store.state.settings.proxyUrl),
    activeSessions: store.state.accounts.filter((a) => a.status === 'active' && a.sessionToken).length,
    ephemeralDisk: IS_EPHEMERAL_RENDER,
    firebaseConfigured: fs.existsSync(path.resolve(process.cwd(), 'firebase-applet-config.json')),
    rateLimit: getRateLimitSnapshot(),
    lastProbe: getLastProbeResult(),
    autoSync: getAutoSyncStatus(),
    sessionRouter: getSessionRouterStats()
  });
});

const sseClients = new Set();
engineEvents.on('event', (evt) => {
  const payload = `data: ${JSON.stringify(evt)}\n\n`;
  for (const client of sseClients) {
    if (evt.adminOnly && !client.isAdmin) continue;
    if (client.isAdmin || !evt.userId || evt.userId === client.userId) {
      try { client.res.write(payload); } catch { sseClients.delete(client); }
    }
  }
});

function emitAdminEvent(type, payload = {}) {
  engineEvents.emit('event', { type, ...payload, adminOnly: true, at: new Date().toISOString() });
}

function emitHealthEvent() {
  engineEvents.emit('event', {
    type: 'health_updated',
    activeSessions: store.state.accounts.filter((a) => a.status === 'active' && a.sessionToken).length,
    proxyEnabled: Boolean(store.state.settings.proxyEnabled && store.state.settings.proxyUrl),
    at: new Date().toISOString()
  });
}

function emitSessionsChanged(action, extra = {}) {
  emitAdminEvent('sessions_updated', { action, ...extra });
  emitHealthEvent();
}

function isInlineToolError(data) {
  if (!data || typeof data !== 'object') return false;
  const st = String(data.status || '').toUpperCase();
  if (data.ok === false || data.success === false) return true;
  if (['ERROR', 'FAIL', 'FAILED', 'FAILURE', 'INVALID'].includes(st)) return true;
  if (data.error && typeof data.error === 'string' && data.error.trim()) return true;
  return false;
}

async function verifySessionLiveness(acc) {
  const probeOpts = { userId: 'admin_bypass', skipStoreCapture: true, skipAutoExpire: true };
  let sawAuthErr = false;
  let lastAuthNote = '';
  let lastErrNote = '';

  const probes = [
    { tool: 'get-wallet-and-loyalty-balance', label: 'wallet balance', args: {} },
    { tool: 'get-saved-addresses', label: 'saved addresses', args: {} },
    { tool: 'get-combos', label: 'combos', args: {} }
  ];

  for (const probe of probes) {
    try {
      const resp = await callDominosTool(probe.tool, probe.args, acc, probeOpts);
      const d = resp.data && typeof resp.data === 'object' ? resp.data : {};
      if (isMcpTransportSessionError(d)) {
        lastErrNote = String(d.error || d.message || 'MCP transport dropped');
        continue;
      }
      if (isSessionAuthError(d)) {
        sawAuthErr = true;
        lastAuthNote = String(d.error || d.message || 'OTP session expired.');
        continue;
      }
      if (!isInlineToolError(d)) {
        if (probe.tool === 'get-wallet-and-loyalty-balance') {
          const wb = deepFindValue(d, ['walletBalance', 'balance', 'piggybankBalance'], 3);
          const lp = deepFindValue(d, ['loyaltyPoints', 'points', 'rewardPoints'], 3);
          if (wb !== undefined && Number.isFinite(Number(wb))) acc.walletBalance = Number(wb);
          if (lp !== undefined && Number.isFinite(Number(lp))) acc.loyaltyPoints = Number(lp);
        }
        return { ok: true, expired: false, note: `Verified live via ${probe.label}` };
      }
      lastErrNote = String(d.error || d.message || `${probe.label} unavailable`);
    } catch (err) {
      if (err.code === 'MCP_SESSION_STALE' || isMcpTransportSessionError(err.message)) {
        lastErrNote = err.message;
        continue;
      }
      if (err.code === 'SESSION_EXPIRED' || isSessionAuthError(err.message)) {
        sawAuthErr = true;
        lastAuthNote = err.message;
        continue;
      }
      lastErrNote = String(err.message || `${probe.label} error`);
    }
  }

  // Only treat as expired when NO probe succeeded AND Domino's explicitly rejected the OTP token!
  if (sawAuthErr && !lastErrNote) {
    return { ok: false, expired: true, note: lastAuthNote || 'OTP session expired.' };
  }
  return {
    ok: false,
    expired: sawAuthErr && /otp\s*session\s*required|token\s*expired|invalid\s*session\s*token/i.test(lastAuthNote),
    note: lastAuthNote || lastErrNote || 'Could not verify session right now.'
  };
}

app.get('/api/stream', (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.status(401).end();
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  res.write(`data: ${JSON.stringify({ type: 'connected', at: new Date().toISOString() })}\n\n`);
  const entry = { res, userId: user.id, isAdmin: isUserAdmin(user) };
  sseClients.add(entry);
  const keepalive = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { clearInterval(keepalive); sseClients.delete(entry); }
  }, 25_000);
  req.on('close', () => { clearInterval(keepalive); sseClients.delete(entry); });
});

// ---------- SSRF-Safe Disk-Cached Image Proxy ----------
app.get('/api/image-proxy', async (req, res) => {
  const rawInput = String(req.query.url || '').trim();
  const rawUrl = normalizeDominosImageUrl(rawInput);
  if (!rawUrl || rawUrl.startsWith('/catalog-images/') || rawUrl.startsWith('/images/')) {
    return res.status(400).json({ error: 'Valid remote image URL required.' });
  }
  if (!isAllowedImageUrl(rawUrl)) return res.status(400).json({ error: 'Image domain not allowed.' });

  const urlHash = crypto.createHash('sha1').update(rawUrl).digest('hex').slice(0, 20);
  const fileBase = `url_${urlHash}`;
  const serveCached = (filename) => {
    const ext = path.extname(filename).toLowerCase();
    const mime =
      ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg';
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    return res.sendFile(path.join(CATALOG_IMG_DIR, filename));
  };

  const existing = findCachedImageFile(fileBase);
  if (existing) return serveCached(existing);

  const user = getAuthUser(req);
  try {
    const localUrl = await cacheImageFromUrl(rawUrl, fileBase, user?.id || req.ip || 'anon');
    if (localUrl && localUrl.startsWith('/catalog-images/')) {
      return serveCached(path.basename(localUrl));
    }
    res.status(502).end();
  } catch {
    res.status(502).end();
  }
});

// ---------- Auth ----------
app.get('/api/auth/session', (req, res) => {
  const user = getAuthUser(req);
  if (!user) return res.json({ user: null, rateLimit: getRateLimitSnapshot() });
  res.json({ user: { ...user, isAdmin: isUserAdmin(user) }, rateLimit: getRateLimitSnapshot(user.id) });
});

app.post('/api/auth/google-login', (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const name = String(req.body?.name || '').trim() || (email.split('@')[0] || 'User').replace(/[._]/g, ' ');
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Valid Google email is required.' });
  }
  let user = store.state.users.find((u) => u.email.toLowerCase() === email);
  const adminMatch = (store.state.settings.adminEmails || []).map((e) => e.toLowerCase()).includes(email);
  if (!user) {
    user = {
      id: uid('usr'),
      email,
      name,
      picture: String(req.body?.picture || ''),
      role: adminMatch ? 'admin' : 'user',
      walletBalance: 0,
      createdAt: new Date().toISOString()
    };
    store.state.users.push(user);
    store.save();
  } else if (adminMatch && user.role !== 'admin') {
    user.role = 'admin';
    store.save();
  }
  const token = signUserToken(user.id);
  res.setHeader('Set-Cookie', `sdo_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`);
  res.json({ token, user: { ...user, isAdmin: isUserAdmin(user) }, rateLimit: getRateLimitSnapshot(user.id) });
});

app.post('/api/auth/logout', (_req, res) => {
  res.setHeader('Set-Cookie', 'sdo_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ ok: true });
});

// ---------- REAL Geocoding & Coordinate Search (OpenStreetMap Nominatim India) ----------
app.get('/api/location/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json({ places: [] });
  try {
    const places = await searchIndiaPlaces(q, 6);
    res.json({ places });
  } catch (err) {
    res.status(502).json({ error: err.message, places: [] });
  }
});

app.get('/api/location/reverse', async (req, res) => {
  const lat = toValidCoord(req.query.lat, -90, 90);
  const lng = toValidCoord(req.query.lng, -180, 180);
  if (!hasValidCoords(lat, lng)) {
    return res.status(400).json({ error: 'Valid lat & lng required.' });
  }
  try {
    const place = await reverseGeocodeIndia(lat, lng);
    res.json({ place });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// ---------- LIVE Domino's Store & Menu Resolution (ZERO MOCK FALLBACK) ----------
app.post('/api/location/resolve', async (req, res) => {
  const user = getAuthUser(req);
  const isAdmin = Boolean(user && isUserAdmin(user));
  try {
    const { searchQuery, lat, lng, placeId, forceRefresh } = req.body || {};
    const validLat = toValidCoord(lat, -90, 90);
    const validLng = toValidCoord(lng, -180, 180);
    const hasCoords = hasValidCoords(validLat, validLng);
    const resolved = await resolveStoreLive(
      {
        searchQuery,
        lat: hasCoords ? validLat : undefined,
        lng: hasCoords ? validLng : undefined,
        placeId,
        forceRefresh: Boolean(forceRefresh)
      },
      user?.id || 'guest'
    );

    if (!resolved.store?.deliverable) {
      return res.json({
        connected: true,
        source: 'live_mcp',
        geo: resolved.geo,
        store: resolved.store,
        menu: { source: 'live_mcp', store: resolved.store, items: [], removedUnavailable: [], categories: [], syncedAt: new Date().toISOString() },
        ...(isAdmin ? { assignedSessionId: resolved.assignedSessionId || null, assignedSessionLabel: resolved.assignedSessionLabel || null } : {}),
        rateLimit: getRateLimitSnapshot(user?.id)
      });
    }

    let menu;
    try {
      const storeHasCoords = hasValidCoords(resolved.store.lat, resolved.store.lng);
      const geoHasCoords = hasValidCoords(resolved.geo?.lat, resolved.geo?.lng);
      const storeForMenu = {
        ...resolved.store,
        ...(!storeHasCoords && geoHasCoords ? { lat: Number(resolved.geo.lat), lng: Number(resolved.geo.lng) } : {})
      };
      // Pass the EXACT same Domino's session that resolved the store (sticky affinity!)
      menu = await syncLiveMenuForStore(storeForMenu, {
        forceRefresh: Boolean(forceRefresh),
        userId: user?.id || 'guest',
        preferredAccountId: resolved.assignedSessionId || ''
      });
      if (menu?.store?.storeId && !resolved.store.storeId) {
        resolved.store.storeId = menu.store.storeId;
        resolved.store.cacheKey = menu.store.storeId;
        if (!resolved.store.name || resolved.store.name.startsWith("Domino's Delivery")) {
          resolved.store.name = menu.store.name || `Domino's Store ${menu.store.storeId}`;
        }
      }
    } catch (menuErr) {
      menu = {
        source: 'live_mcp',
        store: resolved.store,
        items: [],
        removedUnavailable: [],
        priceChanges: [],
        categories: [],
        menuError: menuErr.message,
        syncedAt: new Date().toISOString()
      };
    }
    const safeMenu = menu && !isAdmin
      ? { ...menu, menuDebug: undefined, assignedSessionId: undefined, assignedSessionLabel: undefined }
      : menu;
    res.json({
      connected: true,
      source: 'live_mcp',
      geo: resolved.geo,
      store: resolved.store,
      menu: safeMenu,
      ...(isAdmin ? { assignedSessionId: menu?.assignedSessionId || resolved.assignedSessionId || null, assignedSessionLabel: menu?.assignedSessionLabel || resolved.assignedSessionLabel || null } : {}),
      rateLimit: getRateLimitSnapshot(user?.id)
    });
  } catch (err) {
    // Return REAL geocoded coordinates/address alongside the exact honest upstream error (ZERO fake store/menu data).
    const status = err.code === 'LOCATION_NOT_FOUND' ? 404 : err.code === 'LOCATION_REQUIRED' ? 400 : err.status || 502;
    res.status(status).json({
      connected: false,
      error: err.message,
      code: err.code || 'UPSTREAM_ERROR',
      geo: err.geo || null,
      ...(isAdmin
        ? {
            debug: {
              argsSent: err.argsSent || null,
              hasActiveSession: Boolean(err.hasActiveSession),
              assignedAccount: err.assignedAccount || null,
              assignedSessionId: err.assignedSessionId || null,
              toolNames: err.toolNames || [],
              cartProbeLog: err.cartProbeLog || [],
              resolveAttempts: err.resolveAttempts || [],
              discoveredStoreId: err.discoveredStoreId || null,
              toolSchemaInfo: err.toolSchemaInfo || null,
              rawData: err.rawData || null
            }
          }
        : {}),
      rateLimit: getRateLimitSnapshot(user?.id)
    });
  }
});

app.get('/api/menu', async (req, res) => {
  const user = getAuthUser(req);
  const isAdmin = Boolean(user && isUserAdmin(user));
  const storeId = String(req.query.storeId || req.query.cacheKey || '').trim();
  if (!storeId) return res.status(400).json({ error: 'storeId is required.' });
  const cached = getCachedMenuForKey(storeId);
  if (!cached) {
    return res.status(404).json({ error: "No live menu cached for this store yet. Resolve a location with an active Domino's connection first." });
  }
  const ttlMs = (store.state.settings.menuTtlSeconds || 180) * 1000;
  const isStale = !cached.syncedAt || Date.now() - Date.parse(cached.syncedAt) >= ttlMs || !cached.items?.length;
  const stripForClient = (m) => (!isAdmin && m ? { ...m, menuDebug: undefined, assignedSessionId: undefined, assignedSessionLabel: undefined } : m);
  if (req.query.refresh === '1' || isStale) {
    try {
      const fresh = await syncLiveMenuForStore({ ...cached.store }, {
        forceRefresh: req.query.refresh === '1',
        userId: user?.id || 'guest'
      });
      return res.json({ source: fresh.source || 'live_mcp', store: fresh.store || cached.store, menu: stripForClient(fresh), rateLimit: getRateLimitSnapshot(user?.id) });
    } catch (err) {
      if (cached.items?.length && req.query.refresh !== '1') {
        return res.json({
          source: cached.source,
          store: cached.store,
          menu: stripForClient({ ...cached, staleFallback: true, menuWarning: `Showing last synced menu (${err.message})` }),
          rateLimit: getRateLimitSnapshot(user?.id)
        });
      }
      return res.status(err.status || 502).json({ error: err.message, code: err.code || 'SYNC_FAILED' });
    }
  }
  res.json({ source: cached.source, store: cached.store, menu: stripForClient(cached), rateLimit: getRateLimitSnapshot(user?.id) });
});

// ---------- User Profile & Shared Indian Address Formatting / Validation ----------
const cleanText = (v, max = 140) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

function normalizeIndianPhoneInput(raw) {
  let digits = String(raw ?? '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return digits.slice(0, 10);
}

function normalizePincodeInput(raw) {
  return String(raw ?? '').replace(/\D/g, '').slice(0, 6);
}

function formatAddressLine(a = {}) {
  const head = [a.houseNo, a.floorTower].map((x) => cleanText(x)).filter(Boolean).join(', ');
  const lm = cleanText(a.landmark);
  const lmPart = lm ? (/^(near|opp|opposite|behind|next to|beside)\b/i.test(lm) ? lm : `Near ${lm}`) : '';
  return [head, lmPart].filter(Boolean).join(', ');
}

function normalizeSavedAddressInput(raw = {}) {
  const addressType = ['Home', 'Work', 'Other'].includes(raw.addressType) ? raw.addressType : 'Home';
  const obj = {
    label: cleanText(raw.label || addressType, 40) || addressType,
    houseNo: cleanText(raw.houseNo, 120),
    floorTower: cleanText(raw.floorTower, 80),
    street: cleanText(raw.street, 140),
    landmark: cleanText(raw.landmark, 140),
    city: cleanText(raw.city, 80),
    pincode: normalizePincodeInput(raw.pincode),
    addressType,
    instructions: cleanText(raw.instructions, 200),
    forSomeoneElse: Boolean(raw.forSomeoneElse),
    receiverName: cleanText(raw.receiverName, 80),
    receiverPhone: normalizeIndianPhoneInput(raw.receiverPhone),
    altPhone: normalizeIndianPhoneInput(raw.altPhone),
    lat: toValidCoord(raw.lat, -90, 90),
    lng: toValidCoord(raw.lng, -180, 180)
  };
  obj.formattedAddress = formatAddressLine(obj);
  return obj;
}

function isValidIndianMobile(digits) {
  return /^[6-9]\d{9}$/.test(digits) && !/^(\d)\1{9}$/.test(digits);
}

function validateIndianAddress(norm, { requireReceiver = false } = {}) {
  if (!norm.houseNo || norm.houseNo.length < 2) {
    return { ok: false, field: 'houseNo', error: 'Enter your Flat / House / Floor No (at least 2 characters).' };
  }
  if (!norm.landmark || norm.landmark.length < 3) {
    return { ok: false, field: 'landmark', error: 'Enter a clear Landmark / Area (at least 3 characters).' };
  }
  // Pincode & city are silently resolved from GPS/store — only validate pincode if non-empty
  if (norm.pincode && !/^[1-9]\d{5}$/.test(norm.pincode)) {
    return { ok: false, field: 'pincode', error: 'Resolved pincode is invalid.' };
  }
  const mustHaveReceiver = requireReceiver || norm.forSomeoneElse;
  if (mustHaveReceiver && (!norm.receiverName || norm.receiverName.length < 2)) {
    return { ok: false, field: 'receiverName', error: norm.forSomeoneElse ? "Enter the receiver's full name." : 'Receiver name is required (at least 2 characters).' };
  }
  if (norm.receiverName && norm.receiverName.length < 2) {
    return { ok: false, field: 'receiverName', error: 'Receiver name must be at least 2 characters.' };
  }
  if (mustHaveReceiver && !isValidIndianMobile(norm.receiverPhone)) {
    return { ok: false, field: 'receiverPhone', error: 'Enter a valid 10-digit Indian mobile number (starts with 6–9).' };
  }
  if (norm.receiverPhone && !isValidIndianMobile(norm.receiverPhone)) {
    return { ok: false, field: 'receiverPhone', error: 'Enter a valid 10-digit Indian mobile number (no repeated digits).' };
  }
  return { ok: true };
}

function ensureUserAddresses(user) {
  if (!Array.isArray(user.addresses)) user.addresses = [];
  if (!user.addresses.length && user.savedAddress && (user.savedAddress.houseNo || user.savedAddress.landmark)) {
    user.addresses.push({
      id: uid('addr'),
      ...normalizeSavedAddressInput({
        ...user.savedAddress,
        receiverName: user.savedReceiver?.name || user.name || '',
        receiverPhone: user.savedReceiver?.phone || ''
      }),
      isDefault: true,
      createdAt: new Date().toISOString()
    });
  }
  user.addresses = user.addresses.map((a) => ({
    ...a,
    formattedAddress: a.formattedAddress || formatAddressLine(a)
  }));
  if (user.addresses.length && !user.addresses.some((a) => a.isDefault)) {
    user.addresses[0].isDefault = true;
  }
  return user.addresses;
}

app.get('/api/profile', requireAuth, (req, res) => {
  const addresses = ensureUserAddresses(req.user);
  const def = addresses.find((a) => a.isDefault) || addresses[0] || req.user.savedAddress || null;
  res.json({
    user: { ...req.user, isAdmin: isUserAdmin(req.user) },
    savedAddress: def,
    savedReceiver: req.user.savedReceiver || null,
    addresses
  });
});

app.put('/api/profile', requireAuth, (req, res) => {
  const { name, savedAddress, savedReceiver } = req.body || {};
  if (name !== undefined) {
    const cleanedName = cleanText(name, 80);
    if (!cleanedName || cleanedName.length < 2) {
      return res.status(400).json({ field: 'name', error: 'Enter your full name (at least 2 characters).' });
    }
    req.user.name = cleanedName;
  }
  if (savedAddress && typeof savedAddress === 'object') {
    const normAddr = normalizeSavedAddressInput(savedAddress);
    const v = validateIndianAddress(normAddr);
    if (!v.ok) return res.status(400).json({ field: v.field, error: v.error });
    req.user.savedAddress = normAddr;
  }
  if (savedReceiver && typeof savedReceiver === 'object') {
    const phone = normalizeIndianPhoneInput(savedReceiver.phone);
    if (phone && !isValidIndianMobile(phone)) {
      return res.status(400).json({ field: 'phone', error: 'Enter a valid 10-digit Indian mobile number (starts with 6–9, no repeated digits).' });
    }
    req.user.savedReceiver = {
      name: cleanText(savedReceiver.name || req.user.name || '', 80),
      phone
    };
  }
  store.save();
  res.json({ ok: true, user: { ...req.user, isAdmin: isUserAdmin(req.user) }, addresses: ensureUserAddresses(req.user) });
});

app.post('/api/profile/addresses', requireAuth, (req, res) => {
  const addresses = ensureUserAddresses(req.user);
  if (addresses.length >= 20) {
    return res.status(400).json({ error: 'Maximum 20 saved addresses allowed. Delete an old address first.' });
  }
  const norm = normalizeSavedAddressInput(req.body || {});
  const v = validateIndianAddress(norm);
  if (!v.ok) return res.status(400).json({ field: v.field, error: v.error });
  const makeDefault = Boolean(req.body?.isDefault) || addresses.length === 0;
  if (makeDefault) addresses.forEach((a) => { a.isDefault = false; });
  const addr = { id: uid('addr'), ...norm, isDefault: makeDefault, createdAt: new Date().toISOString() };
  addresses.unshift(addr);
  if (makeDefault) {
    req.user.savedAddress = norm;
    if (norm.receiverName || norm.receiverPhone) {
      req.user.savedReceiver = { name: norm.receiverName || req.user.name, phone: norm.receiverPhone };
    }
  }
  store.save();
  res.json({ ok: true, address: addr, addresses });
});

app.put('/api/profile/addresses/:addrId', requireAuth, (req, res) => {
  const addresses = ensureUserAddresses(req.user);
  const idx = addresses.findIndex((a) => a.id === req.params.addrId);
  if (idx === -1) return res.status(404).json({ error: 'Address not found.' });
  const existing = addresses[idx];
  const merged = normalizeSavedAddressInput({ ...existing, ...(req.body || {}) });
  const v = validateIndianAddress(merged);
  if (!v.ok) return res.status(400).json({ field: v.field, error: v.error });
  const isDefault = req.body?.isDefault !== undefined ? Boolean(req.body.isDefault) : existing.isDefault;
  if (isDefault) addresses.forEach((a) => { a.isDefault = false; });
  addresses[idx] = { ...existing, ...merged, isDefault, updatedAt: new Date().toISOString() };
  if (!addresses.some((a) => a.isDefault)) addresses[0].isDefault = true;
  const def = addresses.find((a) => a.isDefault);
  if (def) {
    req.user.savedAddress = def;
    if (def.receiverName || def.receiverPhone) {
      req.user.savedReceiver = { name: def.receiverName || req.user.name, phone: def.receiverPhone };
    }
  }
  store.save();
  res.json({ ok: true, address: addresses[idx], addresses });
});

app.delete('/api/profile/addresses/:addrId', requireAuth, (req, res) => {
  const addresses = ensureUserAddresses(req.user);
  const next = addresses.filter((a) => a.id !== req.params.addrId);
  if (next.length === addresses.length) return res.status(404).json({ error: 'Address not found.' });
  if (next.length && !next.some((a) => a.isDefault)) next[0].isDefault = true;
  req.user.addresses = next;
  req.user.savedAddress = next.find((a) => a.isDefault) || null;
  store.save();
  res.json({ ok: true, addresses: next });
});

// ---------- Wallet & Direct UPI QR ----------
app.get('/api/wallet', requireAuth, (req, res) => {
  res.json({
    balance: req.user.walletBalance,
    upiId: store.state.settings.upiId,
    upiName: store.state.settings.upiName,
    requests: store.state.walletRequests.filter((r) => r.userId === req.user.id).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
    ledger: store.state.walletLedger.filter((l) => l.userId === req.user.id).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
  });
});

app.post('/api/wallet/qr', requireAuth, async (req, res) => {
  const amount = Math.round(Number(req.body?.amount || 0) * 100) / 100;
  if (!Number.isFinite(amount) || amount < 10 || amount > 100000) {
    return res.status(400).json({ error: 'Enter an amount between Rs 10 and Rs 1,00,000.' });
  }
  try {
    const qr = await generateQrDataUrl(amount, req.body?.orderId ? `Order ${req.body.orderId}` : `Wallet Topup ${req.user.name}`);
    res.json({ amount, purpose: req.body?.purpose || 'wallet_deposit', orderId: req.body?.orderId || null, ...qr });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/wallet/deposit', requireAuth, upload.single('proof'), (req, res) => {
  const amount = Math.round(Number(req.body?.amount || 0) * 100) / 100;
  if (!Number.isFinite(amount) || amount < 10 || amount > 100000) {
    return res.status(400).json({ error: 'Deposit amount must be between Rs 10 and Rs 1,00,000.' });
  }
  const utr = String(req.body?.utr || '').trim().slice(0, 64);
  if (!utr && !req.file) {
    return res.status(400).json({ error: 'Provide a UPI UTR reference number or payment screenshot.' });
  }
  const record = {
    id: uid('wr'),
    userId: req.user.id,
    userEmail: req.user.email,
    userName: req.user.name,
    amount,
    purpose: 'wallet_deposit',
    orderId: null,
    utr,
    proofUrl: req.file ? `/uploads/${req.file.filename}` : null,
    status: 'pending',
    adminNote: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  store.state.walletRequests.unshift(record);
  store.save();
  engineEvents.emit('event', { type: 'wallet_request', userId: req.user.id, requestId: record.id });
  res.json({ ok: true, request: record });
});

// ---------- Cart Validation & Orders (Uses ONLY real live cached store menu) ----------
app.post('/api/cart/validate', (req, res) => {
  try {
    const { storeId, cacheKey, items, address, receiver, requireAddress = false } = req.body || {};
    const menuKey = String(storeId || cacheKey || '').trim();
    const menuData = getCachedMenuForKey(menuKey) || getCachedMenuForKey(cacheKey);
    if (!menuData || !menuData.items?.length) {
      return res.status(400).json({
        ok: false,
        code: 'MENU_NOT_LOADED',
        error: "Live store menu is not loaded yet. Detect your location to connect a deliverable Domino's store."
      });
    }
    const storeDeliverable = menuData.store?.deliverable !== false;
    if (!storeDeliverable) {
      return res.status(400).json({
        ok: false,
        code: 'UNSERVICEABLE',
        storeDeliverable: false,
        error: "Domino's does not deliver to the selected location yet."
      });
    }
    if (!Array.isArray(items) || !items.length) {
      return res.status(400).json({ ok: false, code: 'EMPTY_CART', error: 'Your cart is empty. Add at least one item first.' });
    }
    const totals = computeOrderTotals(items, menuData);
    let addressValid = null;
    let addressError = null;
    let addressField = null;
    if (requireAddress || (address && (address.houseNo || address.landmark))) {
      const normAddr = normalizeSavedAddressInput({
        ...(address || {}),
        forSomeoneElse: Boolean(receiver?.forSomeoneElse),
        receiverName: receiver?.name || '',
        receiverPhone: receiver?.phone || '',
        altPhone: receiver?.altPhone || ''
      });
      const v = validateIndianAddress(normAddr, { requireReceiver: Boolean(requireAddress) });
      addressValid = v.ok;
      if (!v.ok) {
        addressError = v.error;
        addressField = v.field;
      }
    }
    const activeSessionsCount = store.state.accounts.filter((a) => a.status === 'active' && a.sessionToken).length;
    res.json({
      ok: true,
      storeDeliverable: true,
      store: {
        storeId: menuData.store?.storeId || '',
        name: menuData.store?.name || '',
        city: menuData.store?.city || '',
        etaMinutes: menuData.store?.etaMinutes || null,
        deliverable: true
      },
      sessionAvailable: activeSessionsCount > 0,
      items: totals.items,
      subtotal: totals.subtotal,
      subtotalMrp: totals.subtotalMrp,
      totalSavings: totals.totalSavings,
      taxes: totals.taxes,
      payableTotal: totals.payableTotal,
      priceChanges: totals.priceChanges,
      addressValid,
      addressError,
      addressField,
      readyToOrder: Boolean(storeDeliverable && totals.items.length && addressValid !== false)
    });
  } catch (err) {
    res.status(400).json({ ok: false, code: err.code || 'CART_INVALID', error: err.message });
  }
});

app.post('/api/orders', requireAuth, async (req, res) => {
  try {
    const { storeId, address, receiver, paymentMethod, legsInput } = req.body || {};
    const normAddr = normalizeSavedAddressInput({
      ...(address || {}),
      forSomeoneElse: Boolean(receiver?.forSomeoneElse),
      receiverName: receiver?.name || '',
      receiverPhone: receiver?.phone || '',
      altPhone: receiver?.altPhone || ''
    });
    const addrCheck = validateIndianAddress(normAddr, { requireReceiver: true });
    if (!addrCheck.ok) {
      return res.status(400).json({ field: addrCheck.field, error: addrCheck.error });
    }
    const menuKey = String(storeId || req.body?.cacheKey || '').trim();
    const menuData = getCachedMenuForKey(menuKey) || getCachedMenuForKey(req.body?.cacheKey);
    if (!menuData || !menuData.items?.length) {
      return res.status(400).json({ error: "Live store menu is not loaded yet. Connect Domino's MCP proxy and resolve a deliverable location first." });
    }
    if (menuData.store?.deliverable === false) {
      return res.status(400).json({ code: 'UNSERVICEABLE', error: "Domino's does not deliver to the selected location yet." });
    }
    // Preserve valid address coords; fall back to resolved store coords only if address lacks valid coords
    const storeLat = toValidCoord(menuData.store?.lat, -90, 90);
    const storeLng = toValidCoord(menuData.store?.lng, -180, 180);
    const finalLat = hasValidCoords(normAddr.lat, normAddr.lng) ? normAddr.lat : hasValidCoords(storeLat, storeLng) ? storeLat : null;
    const finalLng = hasValidCoords(normAddr.lat, normAddr.lng) ? normAddr.lng : hasValidCoords(storeLat, storeLng) ? storeLng : null;

    const rawLegs = Array.isArray(legsInput) && legsInput.length ? legsInput : [];
    if (!rawLegs.length || rawLegs.length > 25) {
      return res.status(400).json({ error: 'Provide between 1 and 25 order bundles.' });
    }
    if (rawLegs.some((l) => !Array.isArray(l?.items) || !l.items.length)) {
      return res.status(400).json({ error: 'Each order bundle must contain at least one item.' });
    }

    let expandedLegs = rawLegs;
    if (store.state.settings.bulkDefaults?.splitPerItemOrCombo !== false && rawLegs.length === 1 && req.body?.orderKind !== 'bulk') {
      const onlyLeg = rawLegs[0];
      const legItems = Array.isArray(onlyLeg.items) ? onlyLeg.items : [];
      const totalItemsQty = legItems.reduce((sum, it) => sum + Math.max(1, Math.round(Number(it?.quantity || 1))), 0);
      if (totalItemsQty > 1 && totalItemsQty <= 20) {
        expandedLegs = [];
        for (const it of legItems) {
          const qty = Math.max(1, Math.min(20, Math.round(Number(it?.quantity || 1))));
          for (let q = 0; q < qty; q++) {
            expandedLegs.push({ label: `Order Leg #${expandedLegs.length + 1} (${it.name || it.skuId})`, preferredCategory: 'any', items: [{ ...it, quantity: 1 }] });
          }
        }
      }
    }

    const now = new Date().toISOString();
    const orderId = uid('ord');
    const orderCode = `SDO-${Math.floor(10000 + Math.random() * 89999)}`;
    const builtLegs = [];
    const allPriceChanges = [];
    let grandSubtotal = 0;
    let grandMrp = 0;
    let grandSavings = 0;
    let grandTaxes = 0;
    let grandTotal = 0;

    expandedLegs.forEach((rawLeg, i) => {
      const totals = computeOrderTotals(rawLeg.items || [], menuData);
      if (totals.priceChanges?.length) allPriceChanges.push(...totals.priceChanges);
      grandSubtotal += totals.subtotal;
      grandMrp += totals.subtotalMrp;
      grandSavings += totals.totalSavings;
      grandTaxes += totals.taxes;
      grandTotal += totals.payableTotal;
      builtLegs.push({
        id: uid('leg'),
        index: i + 1,
        label: String(rawLeg.label || `Order Leg #${i + 1}`).slice(0, 60),
        preferredCategory: ['fresh', 'used', 'old', 'any'].includes(rawLeg.preferredCategory) ? rawLeg.preferredCategory : 'any',
        items: totals.items,
        itemTotal: totals.subtotal,
        itemMrpTotal: totals.subtotalMrp,
        itemSavings: totals.totalSavings,
        taxes: totals.taxes,
        payableTotal: totals.payableTotal,
        status: paymentMethod === 'wallet' ? 'PAYMENT_CONFIRMED' : 'PENDING_PAYMENT',
        stepLabel: paymentMethod === 'wallet' ? 'Payment received — awaiting store confirmation' : 'Awaiting UPI QR payment confirmation',
        assignedAccountId: null,
        assignedAccountLabel: null,
        assignedAccountCategory: null,
        hiddenPromoCode: null,
        hiddenPromoDiscount: 0,
        hiddenGiftCardId: null,
        hiddenGiftCardCode: null,
        hiddenGiftCardAmount: 0,
        dominosCartId: null,
        liveCartGrandTotal: 0,
        cartSummary: null,
        cartError: null,
        addressValidation: null,
        dominosOrderId: null,
        etaMinutes: menuData.store?.etaMinutes || null,
        riderName: null,
        riderPhone: null,
        mapUrl: null,
        cancellationReason: null,
        updatedAt: now,
        timeline: [{ at: now, status: 'CREATED', note: 'Order leg created (server-validated against live menu)', userNote: 'Order received' }]
      });
    });

    grandSubtotal = Math.round(grandSubtotal * 100) / 100;
    grandMrp = Math.round(grandMrp * 100) / 100;
    grandSavings = Math.round(grandSavings * 100) / 100;
    grandTaxes = Math.round(grandTaxes * 100) / 100;
    grandTotal = Math.round(grandTotal * 100) / 100;

    let paymentStatus = 'pending';
    if (paymentMethod === 'wallet') {
      if (req.user.walletBalance < grandTotal) {
        return res.status(400).json({ error: `Insufficient wallet balance (Rs ${req.user.walletBalance.toFixed(2)}). Need Rs ${grandTotal.toFixed(2)}.` });
      }
      store.adjustWallet(req.user.id, -grandTotal, `Order ${orderCode}`, orderId);
      paymentStatus = 'confirmed';
    }

    const order = {
      id: orderId,
      orderCode,
      type: builtLegs.length > 1 ? 'bulk' : 'single',
      batchSize: builtLegs.length,
      userId: req.user.id,
      userEmail: req.user.email,
      userName: req.user.name,
      store: menuData.store,
      address: {
        houseNo: normAddr.houseNo,
        floorTower: normAddr.floorTower,
        street: normAddr.street,
        landmark: normAddr.landmark,
        city: normAddr.city || menuData.store?.city || '',
        pincode: normAddr.pincode || menuData.store?.pincode || '',
        instructions: normAddr.instructions,
        addressType: normAddr.addressType,
        formattedAddress: normAddr.formattedAddress,
        lat: finalLat,
        lng: finalLng
      },
      addressValidation: {
        ok: true,
        deliverable: true,
        checkedAt: now,
        source: 'menu_store'
      },
      receiver: {
        forSomeoneElse: normAddr.forSomeoneElse,
        name: normAddr.receiverName,
        phone: normAddr.receiverPhone,
        altPhone: normAddr.altPhone,
        email: req.user.email
      },
      paymentMethod: paymentMethod === 'wallet' ? 'wallet' : 'qr_direct',
      paymentStatus,
      utr: '',
      proofUrl: null,
      status: paymentStatus === 'confirmed' ? 'PAYMENT_CONFIRMED' : 'PENDING_PAYMENT',
      subtotal: grandSubtotal,
      subtotalMrp: grandMrp,
      totalSavings: grandSavings,
      taxes: grandTaxes,
      grandTotal,
      etaMinutes: menuData.store?.etaMinutes || null,
      riderName: null,
      riderPhone: null,
      mapUrl: null,
      cancellationReason: null,
      createdAt: now,
      updatedAt: now,
      legs: builtLegs
    };

    let qr = null;
    if (order.paymentMethod === 'qr_direct') {
      try {
        qr = await generateQrDataUrl(grandTotal, `Order ${orderCode}`);
      } catch (qrErr) {
        qrErr.code = qrErr.code || 'UPI_NOT_CONFIGURED';
        throw qrErr;
      }
    }

    store.state.orders.unshift(order);
    store.save();
    engineEvents.emit('event', { type: 'order_created', orderId: order.id, userId: req.user.id, status: order.status });
    res.json({
      ok: true,
      cartValidated: true,
      priceChanges: allPriceChanges,
      order: store.sanitizeOrderForUser(order),
      qr,
      walletBalance: req.user.walletBalance
    });
  } catch (err) {
    res.status(400).json({ error: err.message, code: err.code || 'ORDER_CREATE_ERR' });
  }
});

app.post('/api/orders/:id/payment-proof', requireAuth, upload.single('proof'), (req, res) => {
  const order = store.state.orders.find((o) => o.id === req.params.id && o.userId === req.user.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (['confirmed', 'refunded'].includes(order.paymentStatus) || ['CANCELLED', 'DELIVERED'].includes(order.status)) {
    return res.status(400).json({ error: `Cannot submit payment proof for an order that is already ${order.status.toLowerCase()} / ${order.paymentStatus}.` });
  }
  const utr = String(req.body?.utr || '').trim().slice(0, 64);
  if (!utr && !req.file) return res.status(400).json({ error: 'Enter UTR or attach payment screenshot.' });
  order.utr = utr;
  if (req.file) order.proofUrl = `/uploads/${req.file.filename}`;
  order.updatedAt = new Date().toISOString();
  store.state.walletRequests.unshift({
    id: uid('wr'),
    userId: req.user.id,
    userEmail: req.user.email,
    userName: req.user.name,
    amount: order.grandTotal,
    purpose: 'order_payment',
    orderId: order.id,
    utr,
    proofUrl: order.proofUrl,
    status: 'pending',
    adminNote: `Direct QR payment for ${order.orderCode}`,
    createdAt: order.updatedAt,
    updatedAt: order.updatedAt
  });
  store.save();
  engineEvents.emit('event', { type: 'payment_proof_submitted', orderId: order.id, userId: req.user.id });
  res.json({ ok: true, order: store.sanitizeOrderForUser(order) });
});

app.post('/api/orders/:id/sync-cart', requireAuth, async (req, res) => {
  const isAdmin = isUserAdmin(req.user);
  const order = store.state.orders.find((o) => o.id === req.params.id && (isAdmin || o.userId === req.user.id));
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (['CANCELLED', 'DELIVERED'].includes(order.status)) {
    return res.status(400).json({ error: `Cannot sync cart for a ${order.status.toLowerCase()} order.` });
  }
  const targetLegs = (order.legs || []).filter((l) => !l.dominosOrderId && !['CANCELLED', 'DELIVERED'].includes(l.status));
  if (!targetLegs.length) {
    return res.status(400).json({ error: 'All items in this order are already placed or closed.' });
  }
  const results = [];
  for (const leg of targetLegs) {
    try {
      const out = await buildCartForLeg(order.id, leg.id, {
        applyDefaultPromo: false
      });
      results.push(
        isAdmin
          ? { legId: leg.id, ok: out.ok, error: out.error || null, cartSummary: out.cartSummary || null, addressValidation: out.addressValidation || null }
          : {
              legId: leg.id,
              ok: out.ok,
              error: out.ok ? null : out.code === 'UNSERVICEABLE' ? out.error : 'Could not sync cart with the Domino\'s store right now.',
              liveGrandTotal: out.cartSummary?.grandTotal || null,
              addressValidated: Boolean(out.addressValidation?.ok)
            }
      );
    } catch (err) {
      results.push({
        legId: leg.id,
        ok: false,
        code: err.code || 'SYNC_ERR',
        error: isAdmin ? err.message : 'Store cart verification is temporarily unavailable.'
      });
    }
  }
  const allOk = results.length > 0 && results.every((r) => r.ok);
  res.status(allOk ? 200 : results.some((r) => r.ok) ? 200 : 502).json({
    ok: results.some((r) => r.ok),
    allSynced: allOk,
    results,
    order: isAdmin ? order : store.sanitizeOrderForUser(order)
  });
});

const customerTrackCooldown = new Map();
app.post('/api/orders/:id/sync-tracking', requireAuth, async (req, res) => {
  const order = store.state.orders.find((o) => o.id === req.params.id && o.userId === req.user.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  const now = Date.now();
  const last = customerTrackCooldown.get(order.id) || 0;
  if (now - last < 15_000) {
    return res.json({ ok: true, throttled: true, order: store.sanitizeOrderForUser(order) });
  }
  customerTrackCooldown.set(order.id, now);
  try {
    const hasPlacedLegs = (order.legs || []).some((l) => l.dominosOrderId && !['DELIVERED', 'CANCELLED'].includes(l.status));
    if (hasPlacedLegs) await syncLiveOrderTracking(order.id);
    res.json({ ok: true, throttled: false, order: store.sanitizeOrderForUser(order) });
  } catch (err) {
    res.json({ ok: false, error: err.message, order: store.sanitizeOrderForUser(order) });
  }
});

app.get('/api/orders/my', requireAuth, (req, res) => {
  res.json({ orders: store.state.orders.filter((o) => o.userId === req.user.id).map((o) => store.sanitizeOrderForUser(o)) });
});

// ---------- Support Chat ----------
app.get('/api/support/threads', requireAuth, (req, res) => {
  const threads = isUserAdmin(req.user)
    ? store.state.supportThreads
    : store.state.supportThreads.filter((t) => t.userId === req.user.id);
  res.json({
    threads: [...threads].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
    limits: {
      msgsPerMinute: store.state.settings.rateLimits.supportMsgsPerMinute,
      imagesPerHour: store.state.settings.rateLimits.supportImagesPerHour
    }
  });
});

app.post('/api/support/messages', requireAuth, upload.single('image'), (req, res) => {
  const admin = isUserAdmin(req.user);
  if (!admin) {
    const rl = checkSupportRateLimit(req.user.id, Boolean(req.file));
    if (!rl.allowed) return res.status(429).json({ error: rl.reason, retryAfterSec: rl.retryAfterSec });
  }
  const text = String(req.body?.text || '').trim().slice(0, 1200);
  if (!text && !req.file) return res.status(400).json({ error: 'Write a message or attach an image.' });

  let thread = req.body?.threadId ? store.state.supportThreads.find((t) => t.id === req.body.threadId) : null;
  if (thread && !admin && thread.userId !== req.user.id) return res.status(403).json({ error: 'Forbidden.' });

  const now = new Date().toISOString();
  if (!thread) {
    thread = {
      id: uid('thr'),
      userId: req.user.id,
      userEmail: req.user.email,
      userName: req.user.name,
      subject: String(req.body?.subject || text.slice(0, 56) || 'Support Request').slice(0, 80),
      status: 'open',
      updatedAt: now,
      messages: []
    };
    store.state.supportThreads.unshift(thread);
  }
  const msg = {
    id: uid('msg'),
    senderRole: admin && req.body?.asAdmin !== 'false' ? 'admin' : 'user',
    senderName: admin && req.body?.asAdmin !== 'false' ? 'Order Desk' : req.user.name,
    text,
    imageUrl: req.file ? `/uploads/${req.file.filename}` : null,
    createdAt: now
  };
  thread.messages.push(msg);
  thread.updatedAt = now;
  thread.status = msg.senderRole === 'admin' ? 'answered' : 'open';
  store.save();
  engineEvents.emit('event', { type: 'support_message', threadId: thread.id, userId: thread.userId });
  res.json({ ok: true, thread, message: msg });
});

app.patch('/api/support/threads/:id', requireAdmin, (req, res) => {
  const thread = store.state.supportThreads.find((t) => t.id === req.params.id);
  if (!thread) return res.status(404).json({ error: 'Thread not found.' });
  thread.status = req.body?.status === 'resolved' ? 'resolved' : 'open';
  thread.updatedAt = new Date().toISOString();
  store.save();
  res.json({ ok: true, thread });
});

// =====================================================================
//                       ADMIN COMMAND CENTER (REAL ONLY)
// =====================================================================
app.get('/api/admin/overview', requireAdmin, (_req, res) => {
  const orders = store.state.orders;
  const activeAccounts = store.state.accounts.filter((a) => a.status === 'active' && a.sessionToken).length;
  const totalLegs = orders.reduce((acc, o) => acc + (o.legs?.length || 0), 0);
  const placedLegs = orders.reduce((acc, o) => acc + (o.legs || []).filter((l) => ['ORDER_PLACED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(l.status)).length, 0);
  const availableGiftBalance = store.state.giftCards
    .filter((g) => g.status === 'available' || g.status === 'reserved')
    .reduce((sum, g) => sum + Number(g.balance || 0), 0);

  res.json({
    metrics: {
      totalOrders: orders.length,
      pendingPayments: orders.filter((o) => o.paymentStatus === 'pending').length + store.state.walletRequests.filter((w) => w.status === 'pending' && w.purpose === 'wallet_deposit').length,
      totalLegs,
      placedLegs,
      activeAccounts,
      totalAccounts: store.state.accounts.length,
      activePromos: store.state.promos.filter((p) => p.active).length,
      availableGiftBalance: Math.round(availableGiftBalance * 100) / 100,
      openSupportThreads: store.state.supportThreads.filter((t) => t.status === 'open').length
    },
    rateLimit: getRateLimitSnapshot(),
    lastProbe: getLastProbeResult()
  });
});

app.get('/api/admin/orders', requireAdmin, (_req, res) => {
  res.json({ orders: store.state.orders.map((o) => ({ ...o, batchActive: isBatchActive(o.id) })) });
});

app.post('/api/admin/orders/:id/confirm-and-process', requireAdmin, async (req, res) => {
  const order = store.state.orders.find((o) => o.id === req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (['CANCELLED', 'DELIVERED'].includes(order.status) || order.paymentStatus === 'refunded') {
    return res.status(400).json({ error: `Cannot dispatch an order that is ${order.status.toLowerCase()} / ${order.paymentStatus}.` });
  }
  order.paymentStatus = 'confirmed';
  for (const leg of order.legs) {
    if (leg.status === 'PENDING_PAYMENT') {
      leg.status = 'PAYMENT_CONFIRMED';
      leg.stepLabel = 'Payment verified by admin';
    }
  }
  for (const wr of store.state.walletRequests) {
    if (wr.orderId === order.id && wr.status === 'pending') {
      wr.status = 'approved';
      wr.adminNote = 'Confirmed and dispatched to live engine';
      wr.updatedAt = new Date().toISOString();
    }
  }
  store.save();
  try {
    const dispatch = await dispatchOrderBatch(order.id, { concurrency: req.body?.concurrency, delayMs: req.body?.delayMs });
    res.json({ ok: true, dispatch, order });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/admin/orders/:id/sync-tracking', requireAdmin, async (req, res) => {
  try {
    const results = await syncLiveOrderTracking(req.params.id);
    res.json({ ok: true, results });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.post('/api/admin/orders/:id/pause', requireAdmin, (req, res) => res.json(pauseBatch(req.params.id)));

app.post('/api/admin/orders/:id/legs/:legId/retry', requireAdmin, async (req, res) => {
  try {
    const leg = await retryLeg(req.params.id, req.params.legId, req.body?.accountId || null);
    res.json({ ok: true, leg });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/admin/orders/:id/legs/:legId/build-cart', requireAdmin, async (req, res) => {
  try {
    const out = await buildCartForLeg(req.params.id, req.params.legId, {
      accountId: req.body?.accountId || null,
      applyDefaultPromo: Boolean(req.body?.applyDefaultPromo),
      promoCode: req.body?.promoCode || ''
    });
    res.status(out.ok ? 200 : 400).json(out);
  } catch (err) {
    res.status(err.code === 'SESSION_REQUIRED' ? 401 : 400).json({ error: err.message, code: err.code || 'CART_BUILD_ERR' });
  }
});

app.post('/api/admin/orders/:id/legs/:legId/apply-gift-card-manual', requireAdmin, async (req, res) => {
  try {
    const out = await applyManualGiftCardToLeg(req.params.id, req.params.legId, {
      giftCardId: req.body?.giftCardId || null,
      appliedAmount: req.body?.appliedAmount,
      placeRemaining: Boolean(req.body?.placeRemaining),
      paymentMode: req.body?.paymentMode || 'UPI'
    });
    res.json(out);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch('/api/admin/orders/:id/tracking', requireAdmin, (req, res) => {
  const order = store.state.orders.find((o) => o.id === req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  const { legId, status, etaMinutes, riderName, riderPhone, mapUrl, cancellationReason, dominosOrderId, refundToWallet, adminNote } = req.body || {};
  const now = new Date().toISOString();
  const targets = legId ? order.legs.filter((l) => l.id === legId) : order.legs;
  for (const leg of targets) {
    if (status) leg.status = status;
    if (etaMinutes !== undefined && etaMinutes !== '') leg.etaMinutes = Number(etaMinutes);
    if (riderName !== undefined) leg.riderName = String(riderName).trim();
    if (riderPhone !== undefined) leg.riderPhone = String(riderPhone).trim();
    if (mapUrl !== undefined) leg.mapUrl = String(mapUrl).trim();
    if (dominosOrderId !== undefined && dominosOrderId !== '') leg.dominosOrderId = String(dominosOrderId).trim();
    if (cancellationReason !== undefined) leg.cancellationReason = String(cancellationReason).trim();
    leg.updatedAt = now;
    leg.stepLabel = adminNote || (status ? `Status updated to ${status}` : leg.stepLabel);
    leg.timeline.push({ at: now, status: leg.status, note: adminNote || `Admin updated: ${leg.status}`, userNote: cancellationReason ? `Cancelled: ${cancellationReason}` : riderPhone ? `${leg.status} — Rider ${riderName || ''} ${riderPhone}` : adminNote || `Order status: ${leg.status}` });
  }
  if (!legId) {
    if (status) order.status = status;
    if (etaMinutes !== undefined && etaMinutes !== '') order.etaMinutes = Number(etaMinutes);
    if (riderName !== undefined) order.riderName = String(riderName).trim();
    if (riderPhone !== undefined) order.riderPhone = String(riderPhone).trim();
    if (mapUrl !== undefined) order.mapUrl = String(mapUrl).trim();
    if (cancellationReason !== undefined) order.cancellationReason = String(cancellationReason).trim();
  }
  let refunded = false;
  if (status === 'CANCELLED' && refundToWallet && order.paymentStatus === 'confirmed') {
    store.adjustWallet(order.userId, order.grandTotal, `Refund for cancelled order ${order.orderCode}`, order.id);
    order.paymentStatus = 'refunded';
    refunded = true;
  }
  order.updatedAt = now;
  store.save();
  engineEvents.emit('event', { type: 'tracking_update', orderId: order.id, userId: order.userId, status: order.status });
  res.json({ ok: true, refunded, order });
});

// Admin Domino's Sessions (STRICTLY REAL OTP & MCP CALLS — ZERO FAKE TOKENS)
function serializeAccountForBackup(acc) {
  return {
    label: acc.label || '',
    phone: acc.phone || '',
    category: ['fresh', 'used', 'old'].includes(acc.category) ? acc.category : 'fresh',
    categorySource: acc.categorySource || 'manual',
    menuOnly: Boolean(acc.menuOnly),
    classification: acc.classification || null,
    sessionToken: acc.sessionToken || '',
    cartId: acc.cartId || '',
    selectedStore: acc.selectedStore || null,
    selectedAddress: acc.selectedAddress || null,
    status: acc.sessionToken ? (acc.status || 'active') : (acc.status || 'needs_otp'),
    dailyOrderCap: Math.max(1, Math.min(50, Number(acc.dailyOrderCap || 5))),
    walletBalance: Number(acc.walletBalance || 0),
    loyaltyPoints: Number(acc.loyaltyPoints || 0),
    createdAt: acc.createdAt || new Date().toISOString()
  };
}

app.get('/api/admin/accounts', requireAdmin, (_req, res) => {
  const sessionRouter = getSessionRouterStats();
  const byAcc = sessionRouter.assignedUsersByAccount || {};
  res.json({
    accounts: store.state.accounts.map((a) => ({
      ...store.sanitizeAccountForClient(a),
      assignedUsers: byAcc[a.id] || []
    })),
    sessionRouter
  });
});

app.patch('/api/admin/accounts/:id/menu-only', requireAdmin, (req, res) => {
  const acc = store.state.accounts.find((a) => a.id === req.params.id);
  if (!acc) return res.status(404).json({ error: 'Account not found.' });
  const nextVal = req.body?.menuOnly !== undefined ? Boolean(req.body.menuOnly) : !Boolean(acc.menuOnly);
  acc.menuOnly = nextVal;
  store.save();
  emitAdminEvent('sessions_updated', { accountId: acc.id, action: nextVal ? 'menu_only_on' : 'menu_only_off' });
  res.json({ ok: true, account: store.sanitizeAccountForClient(acc), sessionRouter: getSessionRouterStats() });
});

app.get('/api/admin/accounts/export', requireAdmin, (req, res) => {
  const idsRaw = String(req.query.ids || '').trim();
  const idSet = idsRaw ? new Set(idsRaw.split(',').map((s) => s.trim()).filter(Boolean)) : null;
  const rows = store.state.accounts
    .filter((a) => !idSet || idSet.has(a.id))
    .map(serializeAccountForBackup);
  const payload = {
    version: 1,
    exportedAt: new Date().toISOString(),
    count: rows.length,
    accounts: rows
  };
  if (req.query.download === '1') {
    const dateTag = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Disposition', `attachment; filename="s-dominos-sessions-${dateTag}.json"`);
  }
  res.json(payload);
});

app.get('/api/admin/accounts/:id/export', requireAdmin, (req, res) => {
  const acc = store.state.accounts.find((a) => a.id === req.params.id);
  if (!acc) return res.status(404).json({ error: 'Account not found.' });
  res.json({
    version: 1,
    exportedAt: new Date().toISOString(),
    count: 1,
    account: serializeAccountForBackup(acc)
  });
});

app.post('/api/admin/accounts/import', requireAdmin, async (req, res) => {
  const body = req.body || {};
  const autoDetect = Boolean(body.autoDetect);
  let rawItems = [];
  if (Array.isArray(body)) {
    rawItems = body;
  } else if (Array.isArray(body.accounts)) {
    rawItems = body.accounts;
  } else if (body.account && typeof body.account === 'object') {
    rawItems = [body.account];
  } else if (typeof body.jsonText === 'string') {
    let parsed;
    try {
      parsed = JSON.parse(body.jsonText);
    } catch (err) {
      return res.status(400).json({ error: `Invalid JSON: ${err.message}` });
    }
    if (Array.isArray(parsed)) rawItems = parsed;
    else if (Array.isArray(parsed?.accounts)) rawItems = parsed.accounts;
    else if (parsed?.account && typeof parsed.account === 'object') rawItems = [parsed.account];
    else if (parsed && typeof parsed === 'object') rawItems = [parsed];
  } else if (body.sessionToken || body.phone || body.mobile) {
    rawItems = [body];
  }

  if (!rawItems.length) {
    return res.status(400).json({ error: 'No session objects found in JSON payload.' });
  }
  if (rawItems.length > 100) {
    return res.status(400).json({ error: 'Import up to 100 sessions per batch.' });
  }

  let imported = 0;
  let updated = 0;
  const errors = [];
  const toAutoDetect = [];

  rawItems.forEach((raw, idx) => {
    const rowNum = idx + 1;
    if (!raw || typeof raw !== 'object') {
      errors.push({ row: rowNum, error: 'Entry must be a JSON object.' });
      return;
    }
    const phone = normalizeIndianMobile(raw.phone || raw.mobile || raw.mobileNumber || '');
    const tok = String(raw.sessionToken || raw.session_token || raw.token || '').trim();
    if (!isValidIndianMobile(phone)) {
      errors.push({ row: rowNum, error: `Invalid 10-digit Indian mobile: "${raw.phone || raw.mobile || ''}"` });
      return;
    }
    if (!tok || tok.length < 8) {
      errors.push({ row: rowNum, phone, error: 'Missing or invalid sessionToken (min 8 characters).' });
      return;
    }
    const category = ['fresh', 'used', 'old'].includes(String(raw.category || '').toLowerCase())
      ? String(raw.category).toLowerCase()
      : 'fresh';
    const label = String(raw.label || `${category[0].toUpperCase() + category.slice(1)} ${phone.slice(-4)}`).trim().slice(0, 60);
    const cap = Math.max(1, Math.min(50, Number(raw.dailyOrderCap || raw.dailyCap || 5)));
    const cartId = String(raw.cartId || raw.cart_id || '').trim();
    const status = ['active', 'cooldown', 'needs_otp', 'expired', 'logged_out'].includes(String(raw.status || '').toLowerCase())
      ? String(raw.status).toLowerCase()
      : 'active';

    const existing = store.state.accounts.find((a) => normalizeIndianMobile(a.phone) === phone);
    if (existing) {
      existing.label = label;
      existing.phone = phone;
      existing.sessionToken = tok;
      if (cartId) existing.cartId = cartId;
      if (raw.selectedStore && typeof raw.selectedStore === 'object') existing.selectedStore = raw.selectedStore;
      if (raw.selectedAddress && typeof raw.selectedAddress === 'object') existing.selectedAddress = raw.selectedAddress;
      if (raw.category) existing.category = category;
      if (raw.categorySource) existing.categorySource = raw.categorySource;
      if (raw.classification && typeof raw.classification === 'object') existing.classification = raw.classification;
      if (Number.isFinite(Number(raw.walletBalance))) existing.walletBalance = Number(raw.walletBalance);
      if (Number.isFinite(Number(raw.loyaltyPoints))) existing.loyaltyPoints = Number(raw.loyaltyPoints);
      existing.dailyOrderCap = cap;
      existing.status = status === 'needs_otp' || status === 'logged_out' ? 'active' : status;
      existing.lastRefreshedAt = new Date().toISOString();
      existing.lastError = '';
      existing.otpPending = false;
      updated += 1;
      if (autoDetect && existing.categorySource !== 'auto_detected') toAutoDetect.push(existing);
    } else {
      const acc = {
        id: uid('acc'),
        label,
        phone,
        category,
        categorySource: raw.categorySource === 'auto_detected' ? 'auto_detected' : 'manual',
        classification: raw.classification && typeof raw.classification === 'object' ? raw.classification : null,
        sessionToken: tok,
        cartId,
        selectedStore: raw.selectedStore && typeof raw.selectedStore === 'object' ? raw.selectedStore : null,
        selectedAddress: raw.selectedAddress && typeof raw.selectedAddress === 'object' ? raw.selectedAddress : null,
        status: status === 'needs_otp' || status === 'logged_out' ? 'active' : status,
        dailyOrderCap: cap,
        ordersToday: 0,
        lastUsedAt: null,
        lastRefreshedAt: new Date().toISOString(),
        walletBalance: Number.isFinite(Number(raw.walletBalance)) ? Number(raw.walletBalance) : 0,
        loyaltyPoints: Number.isFinite(Number(raw.loyaltyPoints)) ? Number(raw.loyaltyPoints) : 0,
        lastError: '',
        otpPending: false,
        runtimeOpen: false,
        createdAt: raw.createdAt || new Date().toISOString()
      };
      store.state.accounts.unshift(acc);
      imported += 1;
      if (autoDetect && acc.categorySource !== 'auto_detected') toAutoDetect.push(acc);
    }
  });

  if (imported || updated) {
    store.save();
    emitSessionsChanged('imported', { imported, updated });
  }

  for (const acc of toAutoDetect.slice(0, 10)) {
    try {
      await classifyAccountLive(acc, { userId: 'admin_bypass' });
    } catch {
      // keep imported session active even if upstream classify fails
    }
  }
  if (toAutoDetect.length) emitSessionsChanged('auto_detected');

  res.json({
    ok: imported > 0 || updated > 0,
    imported,
    updated,
    skipped: errors.length,
    errors,
    accounts: store.state.accounts.map((a) => store.sanitizeAccountForClient(a)),
    sessionRouter: getSessionRouterStats()
  });
});

app.post('/api/admin/accounts', requireAdmin, async (req, res) => {
  const { label, phone, category, sessionToken, dailyOrderCap } = req.body || {};
  if (!phone) return res.status(400).json({ error: 'Phone number is required.' });
  const tok = String(sessionToken || '').trim();
  const acc = {
    id: uid('acc'),
    label: String(label || `Account ${phone.slice(-4)}`).slice(0, 60),
    phone: String(phone).trim().slice(0, 20),
    category: ['fresh', 'used', 'old'].includes(category) ? category : 'fresh',
    categorySource: 'manual',
    classification: null,
    sessionToken: tok,
    status: tok ? 'active' : 'needs_otp',
    dailyOrderCap: Math.max(1, Math.min(50, Number(dailyOrderCap || 5))),
    ordersToday: 0,
    lastUsedAt: null,
    lastRefreshedAt: tok ? new Date().toISOString() : null,
    walletBalance: 0,
    loyaltyPoints: 0,
    lastError: '',
    otpPending: false,
    runtimeOpen: false,
    createdAt: new Date().toISOString()
  };
  store.state.accounts.unshift(acc);
  store.save();
  emitSessionsChanged('added', { accountId: acc.id });
  let classification = null;
  if (tok) {
    try {
      const cls = await classifyAccountLive(acc, { userId: 'admin_bypass' });
      classification = cls.classification || null;
      emitSessionsChanged('auto_detected', { accountId: acc.id });
    } catch {
      // keep saved session even if classification fails
    }
  }
  res.json({ ok: true, account: store.sanitizeAccountForClient(acc), classification });
});

app.post('/api/admin/accounts/otp-onboard', requireAdmin, async (req, res) => {
  const phone = normalizeIndianMobile(req.body?.phone);
  if (!isValidIndianMobile(phone)) return res.status(400).json({ error: 'Enter a valid 10-digit Indian mobile number (starts with 6–9).' });
  const category = ['fresh', 'used', 'old'].includes(req.body?.category) ? req.body.category : 'fresh';
  const label = String(req.body?.label || `${category[0].toUpperCase() + category.slice(1)} ${phone.slice(-4)}`).slice(0, 60);
  const dailyOrderCap = Math.max(1, Math.min(50, Number(req.body?.dailyOrderCap || 5)));

  let acc = store.state.accounts.find((a) => normalizeIndianMobile(a.phone) === phone);
  if (!acc) {
    acc = {
      id: uid('acc'), label, phone, category, sessionToken: '', status: 'needs_otp',
      dailyOrderCap, ordersToday: 0, lastUsedAt: null, lastRefreshedAt: null,
      walletBalance: 0, loyaltyPoints: 0, lastError: '', otpPending: false, runtimeOpen: false,
      createdAt: new Date().toISOString()
    };
    store.state.accounts.unshift(acc);
  } else {
    acc.category = category;
    acc.label = label || acc.label;
    acc.dailyOrderCap = dailyOrderCap;
  }
  try {
    const resp = await sendOrVerifyOtpSmart({ action: 'SEND', phone }, { userId: 'admin_bypass' });
    const assessment = assessOtpResponse(resp.data, 'SEND');
    if (!assessment.ok) {
      acc.otpPending = false;
      acc.lastError = assessment.message;
      store.save();
      return res.status(400).json({ error: assessment.message, code: 'OTP_REJECTED', data: resp.data, argsSent: resp.argsSent, attempts: resp.attempts || [], toolSchemaInfo: resp.toolSchemaInfo || null, account: store.sanitizeAccountForClient(acc) });
    }
    acc.otpPending = true;
    if (!acc.sessionToken) acc.status = 'needs_otp';
    acc.lastError = '';
    store.save();
    res.json({ ok: true, live: true, verifiedSent: Boolean(assessment.verifiedSent), message: assessment.message, data: resp.data, argsSent: resp.argsSent, attempts: resp.attempts || [], toolSchemaInfo: resp.toolSchemaInfo || null, account: store.sanitizeAccountForClient(acc) });
  } catch (err) {
    acc.lastError = err.message;
    store.save();
    res.status(err.status || 502).json({ error: err.message, code: err.code || 'OTP_SEND_FAILED', data: err.data || null, argsSent: err.argsSent || null, attempts: err.attempts || [], toolSchemaInfo: err.toolSchemaInfo || null, account: store.sanitizeAccountForClient(acc) });
  }
});

app.post('/api/admin/accounts/:id/otp-send', requireAdmin, async (req, res) => {
  const acc = store.state.accounts.find((a) => a.id === req.params.id);
  if (!acc) return res.status(404).json({ error: 'Account not found.' });
  const phone = normalizeIndianMobile(acc.phone);
  if (!isValidIndianMobile(phone)) return res.status(400).json({ error: 'Saved phone number must be a valid 10-digit Indian mobile (starts with 6–9).' });
  try {
    const resp = await sendOrVerifyOtpSmart({ action: 'SEND', phone }, { userId: 'admin_bypass' });
    const assessment = assessOtpResponse(resp.data, 'SEND');
    if (!assessment.ok) {
      acc.otpPending = false;
      acc.lastError = assessment.message;
      store.save();
      return res.status(400).json({ error: assessment.message, code: 'OTP_REJECTED', data: resp.data, argsSent: resp.argsSent, attempts: resp.attempts || [], toolSchemaInfo: resp.toolSchemaInfo || null });
    }
    acc.otpPending = true;
    if (!acc.sessionToken) acc.status = 'needs_otp';
    acc.lastError = '';
    store.save();
    res.json({ ok: true, live: true, verifiedSent: Boolean(assessment.verifiedSent), message: assessment.message, data: resp.data, argsSent: resp.argsSent, attempts: resp.attempts || [], toolSchemaInfo: resp.toolSchemaInfo || null, account: store.sanitizeAccountForClient(acc) });
  } catch (err) {
    acc.lastError = err.message;
    store.save();
    res.status(err.status || 502).json({ error: err.message, code: err.code || 'OTP_SEND_FAILED', data: err.data || null, argsSent: err.argsSent || null, attempts: err.attempts || [], toolSchemaInfo: err.toolSchemaInfo || null });
  }
});

app.post('/api/admin/accounts/:id/otp-verify', requireAdmin, async (req, res) => {
  const acc = store.state.accounts.find((a) => a.id === req.params.id);
  if (!acc) return res.status(404).json({ error: 'Account not found.' });
  const otp = String(req.body?.otp || '').trim();
  if (!/^\d{6}$/.test(otp)) return res.status(400).json({ error: 'Enter the exact 6-digit Domino\'s SMS OTP.' });
  const phone = normalizeIndianMobile(acc.phone);
  try {
    const resp = await sendOrVerifyOtpSmart({ action: 'VERIFY', phone, otp }, { userId: 'admin_bypass' });
    const assessment = assessOtpResponse(resp.data, 'VERIFY');
    if (!assessment.ok || !assessment.sessionToken) {
      acc.lastError = assessment.message;
      store.save();
      return res.status(400).json({ error: assessment.message, code: 'OTP_VERIFY_REJECTED', data: resp.data, argsSent: resp.argsSent, attempts: resp.attempts || [], toolSchemaInfo: resp.toolSchemaInfo || null });
    }
    acc.sessionToken = String(assessment.sessionToken);
    acc.status = 'active';
    acc.otpPending = false;
    acc.lastRefreshedAt = new Date().toISOString();
    acc.lastError = '';
    if (resp.data?.selectedAddress) acc.selectedAddress = resp.data.selectedAddress;
    if (resp.data?.selectedStore) acc.selectedStore = resp.data.selectedStore;
    store.save();
    let clsResult = null;
    try {
      clsResult = await classifyAccountLive(acc, { verifyData: resp.data, userId: 'admin_bypass' });
    } catch {
      // session stays saved and active even if follow-up classification fails
    }
    emitSessionsChanged('otp_verified', { accountId: acc.id });
    res.json({
      ok: true,
      live: true,
      message: clsResult?.ok
        ? `Session saved & auto-detected as ${String(acc.category).toUpperCase()} (${clsResult.classification?.reason || ''})`
        : assessment.message,
      data: resp.data,
      argsSent: resp.argsSent,
      toolSchemaInfo: resp.toolSchemaInfo || null,
      classification: acc.classification || null,
      categorySource: acc.categorySource || 'manual',
      account: store.sanitizeAccountForClient(acc)
    });
  } catch (err) {
    acc.lastError = err.message;
    store.save();
    res.status(err.status || 502).json({ error: err.message, code: err.code || 'OTP_VERIFY_FAILED', data: err.data || null, argsSent: err.argsSent || null, attempts: err.attempts || [], toolSchemaInfo: err.toolSchemaInfo || null });
  }
});

app.post('/api/admin/accounts/:id/detect-category', requireAdmin, async (req, res) => {
  const acc = store.state.accounts.find((a) => a.id === req.params.id);
  if (!acc || !acc.sessionToken) return res.status(400).json({ error: 'Account has no active session token to inspect.' });
  const result = await classifyAccountLive(acc, { userId: 'admin_bypass' });
  emitSessionsChanged('auto_detected', { accountId: acc.id });
  res.status(result.ok ? 200 : 502).json({
    ...result,
    account: store.sanitizeAccountForClient(acc)
  });
});

app.post('/api/admin/accounts/:id/refresh', requireAdmin, async (req, res) => {
  const acc = store.state.accounts.find((a) => a.id === req.params.id);
  if (!acc || !acc.sessionToken) return res.status(400).json({ error: 'Account has no session token to refresh.' });
  let refreshedToken = false;
  let message = 'Session verified live.';
  try {
    const resp = await callDominosTool(
      'refresh-auth-token',
      { sessionToken: acc.sessionToken },
      acc,
      { userId: 'admin_bypass', skipStoreCapture: true, skipAutoExpire: true }
    );
    const rData = resp.data && typeof resp.data === 'object' ? resp.data : {};
    if (isSessionAuthError(rData)) {
      const msg = String(rData.error || rData.message || 'OTP session expired or invalid.');
      acc.status = 'expired';
      acc.lastError = msg;
      store.save();
      emitSessionsChanged('expired', { accountId: acc.id });
      return res.status(401).json({ error: `Session expired (${msg}). Re-verify OTP in Admin → Sessions & Live OTP.`, account: store.sanitizeAccountForClient(acc) });
    }
    const newTok = deepFindValue(rData, [
      'sessionToken',
      'session_token',
      'newSessionToken',
      'newToken',
      'authToken',
      'auth_token',
      'accessToken',
      'access_token',
      'jwt',
      'token'
    ]);
    if (newTok && typeof newTok === 'string' && newTok.trim().length >= 8) {
      acc.sessionToken = newTok.trim();
      refreshedToken = true;
      message = 'Session token renewed & active.';
    }

    // Verify liveness reliably (wallet balance → saved addresses → combos, with skipAutoExpire)
    const liveness = await verifySessionLiveness(acc);
    if (!liveness.ok) {
      if (refreshedToken) {
        // Domino's just issued a valid renewed token; keep active even if follow-up probe had a transient glitch
        acc.status = 'active';
        acc.cooldownUntil = null;
        acc.lastError = `Token renewed (verify note: ${liveness.note})`;
        acc.lastRefreshedAt = new Date().toISOString();
        store.save();
        emitSessionsChanged('refreshed', { accountId: acc.id });
        return res.json({ ok: true, live: true, refreshedToken: true, message: `${message} (note: ${liveness.note})`, account: store.sanitizeAccountForClient(acc) });
      }
      if (liveness.expired) {
        acc.status = 'expired';
        acc.lastError = liveness.note;
        store.save();
        emitSessionsChanged('expired', { accountId: acc.id });
        return res.status(401).json({
          error: `Session expired (${liveness.note}). Re-verify OTP.`,
          account: store.sanitizeAccountForClient(acc)
        });
      }
      // Transient/non-auth issue: keep token intact with short auto-recovering cooldown
      acc.status = 'cooldown';
      acc.cooldownUntil = new Date(Date.now() + 2 * 60_000).toISOString();
      acc.lastError = liveness.note;
      store.save();
      emitSessionsChanged('refresh_warn', { accountId: acc.id });
      return res.status(502).json({
        error: `Temporary upstream issue (session kept safe): ${liveness.note}`,
        account: store.sanitizeAccountForClient(acc)
      });
    }

    acc.status = 'active';
    acc.cooldownUntil = null;
    acc.lastError = '';
    acc.lastRefreshedAt = new Date().toISOString();
    store.save();
    try { await classifyAccountLive(acc, { userId: 'admin_bypass' }); } catch {}
    emitSessionsChanged('refreshed', { accountId: acc.id });
    res.json({ ok: true, live: true, refreshedToken, message: `${message} (${liveness.note})`, account: store.sanitizeAccountForClient(acc) });
  } catch (err) {
    // If refresh-auth-token errored transiently (429/timeout/transport/5xx), NEVER expire the user's valid session!
    const isTransient = ['RATE_LIMITED', 'TIMEOUT', 'UPSTREAM_ERROR', 'CLOUDFRONT_BLOCKED', 'PROXY_AUTH_FAILED', 'MCP_SESSION_STALE'].includes(err.code) || isMcpTransportSessionError(err.message);
    if (isTransient) {
      acc.status = 'cooldown';
      acc.cooldownUntil = new Date(Date.now() + 2 * 60_000).toISOString();
      acc.lastError = err.message;
      store.save();
      emitSessionsChanged('refresh_warn', { accountId: acc.id });
      return res.status(err.status || 502).json({ error: `Temporary error (session kept safe): ${err.message}`, account: store.sanitizeAccountForClient(acc) });
    }
    const expired = err.code === 'SESSION_EXPIRED' || isSessionAuthError(err.message);
    if (!expired) {
      // Ambiguous error (e.g. tool validation): fall back to live probes before ever marking expired!
      const fallbackLive = await verifySessionLiveness(acc);
      if (fallbackLive.ok) {
        acc.status = 'active';
        acc.cooldownUntil = null;
        acc.lastError = '';
        acc.lastRefreshedAt = new Date().toISOString();
        store.save();
        emitSessionsChanged('refreshed', { accountId: acc.id });
        return res.json({ ok: true, live: true, refreshedToken: false, message: `Session still valid (${fallbackLive.note}).`, account: store.sanitizeAccountForClient(acc) });
      }
      acc.status = fallbackLive.expired ? 'expired' : 'cooldown';
      if (!fallbackLive.expired) acc.cooldownUntil = new Date(Date.now() + 2 * 60_000).toISOString();
      acc.lastError = fallbackLive.note;
      store.save();
      emitSessionsChanged(fallbackLive.expired ? 'expired' : 'refresh_warn', { accountId: acc.id });
      return res.status(fallbackLive.expired ? 401 : 502).json({ error: fallbackLive.note, account: store.sanitizeAccountForClient(acc) });
    }
    acc.lastError = err.message;
    acc.status = 'expired';
    store.save();
    emitSessionsChanged('expired', { accountId: acc.id });
    res.status(err.status || 401).json({ error: err.message, account: store.sanitizeAccountForClient(acc) });
  }
});

app.post('/api/admin/accounts/health-check', requireAdmin, async (_req, res) => {
  const report = [];
  for (const acc of store.state.accounts) {
    if (!acc.sessionToken) {
      acc.status = 'needs_otp';
      report.push({ id: acc.id, label: acc.label, status: 'needs_otp', note: 'No sessionToken' });
      continue;
    }
    const liveness = await verifySessionLiveness(acc);
    if (liveness.ok) {
      acc.status = 'active';
      acc.cooldownUntil = null;
      acc.lastRefreshedAt = new Date().toISOString();
      acc.lastError = '';
      report.push({ id: acc.id, label: acc.label, status: 'active', note: liveness.note });
    } else if (liveness.expired) {
      acc.status = 'expired';
      acc.lastError = liveness.note;
      report.push({ id: acc.id, label: acc.label, status: 'expired', note: liveness.note });
    } else {
      acc.status = 'cooldown';
      acc.cooldownUntil = new Date(Date.now() + 2 * 60_000).toISOString();
      acc.lastError = liveness.note;
      report.push({ id: acc.id, label: acc.label, status: 'cooldown', note: liveness.note });
    }
  }
  store.save();
  emitSessionsChanged('health_checked', { count: report.length });
  res.json({ ok: true, live: true, report, accounts: store.state.accounts.map((a) => store.sanitizeAccountForClient(a)) });
});

app.post('/api/admin/accounts/close-idle', requireAdmin, (_req, res) => {
  const poolResult = closeIdleAccountSessions(0);
  const mcpResult = closeMcpTransportSession();
  emitSessionsChanged('closed_idle');
  res.json({ ok: true, ...poolResult, mcpTransportClosed: mcpResult.closed });
});

app.post('/api/admin/accounts/:id/close', requireAdmin, (req, res) => {
  const acc = store.state.accounts.find((a) => a.id === req.params.id);
  if (!acc) return res.status(404).json({ error: 'Account not found.' });
  acc.runtimeOpen = false;
  acc.lastClosedAt = new Date().toISOString();
  store.save();
  purgeSessionRuntimeCaches(acc.id, acc.label);
  emitSessionsChanged('closed', { accountId: acc.id });
  res.json({ ok: true, closed: true, account: store.sanitizeAccountForClient(acc) });
});

app.post('/api/admin/accounts/:id/logout', requireAdmin, async (req, res) => {
  const acc = store.state.accounts.find((a) => a.id === req.params.id);
  if (!acc) return res.status(404).json({ error: 'Account not found.' });
  const result = await runLogoutAdapter(acc);
  emitSessionsChanged('logged_out', { accountId: acc.id });
  res.json({ ...result, router: getSessionRouterStats(), account: store.sanitizeAccountForClient(acc) });
});

app.delete('/api/admin/accounts', requireAdmin, (_req, res) => {
  const clearedCount = store.state.accounts.length;
  store.state.accounts = [];
  const purge = purgeSessionRuntimeCaches(null);
  store.save();
  emitSessionsChanged('cleared_all', { clearedCount });
  res.json({ ok: true, clearedCount, ...purge, router: getSessionRouterStats() });
});

app.delete('/api/admin/accounts/:id', requireAdmin, (req, res) => {
  const target = store.state.accounts.find((a) => a.id === req.params.id);
  if (!target) return res.status(404).json({ error: 'Account not found.' });
  store.state.accounts = store.state.accounts.filter((a) => a.id !== req.params.id);
  store.save();
  const purge = purgeSessionRuntimeCaches(target.id, target.label);
  emitSessionsChanged('deleted', { accountId: target.id });
  res.json({ ok: true, deletedId: target.id, ...purge, router: getSessionRouterStats() });
});

// Admin Promos, Gift Cards, Wallet Approvals
app.get('/api/admin/promos', requireAdmin, (_req, res) => res.json({ promos: store.state.promos }));
app.post('/api/admin/promos', requireAdmin, (req, res) => {
  const { code, description, category, minCartValue, discountType, discountValue, maxDiscount, maxUses, expiresAt } = req.body || {};
  if (!code) return res.status(400).json({ error: 'Promo code is required.' });
  const promo = {
    id: uid('prm'),
    code: String(code).trim().toUpperCase().slice(0, 32),
    description: String(description || '').slice(0, 200),
    category: ['fresh', 'used', 'old', 'all'].includes(category) ? category : 'all',
    minCartValue: Math.max(0, Number(minCartValue || 0)),
    discountType: discountType === 'percent' ? 'percent' : 'flat',
    discountValue: Math.max(0, Number(discountValue || 0)),
    maxDiscount: Math.max(0, Number(maxDiscount || discountValue || 0)),
    stackable: false,
    maxUses: Math.max(1, Number(maxUses || 100)),
    usesCount: 0,
    active: true,
    expiresAt: String(expiresAt || '2027-12-31'),
    createdAt: new Date().toISOString()
  };
  store.state.promos.unshift(promo);
  store.save();
  emitAdminEvent('promos_updated');
  res.json({ ok: true, promo });
});
app.patch('/api/admin/promos/:id', requireAdmin, (req, res) => {
  const p = store.state.promos.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Promo not found.' });
  if (req.body.active !== undefined) p.active = Boolean(req.body.active);
  store.save();
  emitAdminEvent('promos_updated');
  res.json({ ok: true, promo: p });
});
app.delete('/api/admin/promos/:id', requireAdmin, (req, res) => {
  store.state.promos = store.state.promos.filter((x) => x.id !== req.params.id);
  store.save();
  emitAdminEvent('promos_updated');
  res.json({ ok: true });
});

app.get('/api/admin/gift-cards', requireAdmin, (_req, res) => res.json({ giftCards: store.state.giftCards.map((g) => store.sanitizeGiftCardForAdmin(g)) }));
app.post('/api/admin/gift-cards', requireAdmin, (req, res) => {
  const { code, pin, initialValue, expiresAt } = req.body || {};
  if (!code || !initialValue) return res.status(400).json({ error: 'Card number and value are required.' });
  const val = Math.max(1, Number(initialValue));
  const gc = {
    id: uid('gc'), code: String(code).replace(/\s+/g, '').slice(0, 32), pin: String(pin || '').trim().slice(0, 12),
    initialValue: val, balance: val, status: 'available', expiresAt: String(expiresAt || '2027-12-31'),
    assignedOrderId: null, assignedLegId: null, assignedAccountId: null, lastCheckedAt: null,
    history: [{ at: new Date().toISOString(), event: 'ADDED', note: `Added Rs ${val} gift card` }]
  };
  store.state.giftCards.unshift(gc);
  store.save();
  emitAdminEvent('gift_cards_updated');
  res.json({ ok: true, giftCard: store.sanitizeGiftCardForAdmin(gc) });
});
app.post('/api/admin/gift-cards/:id/check-balance', requireAdmin, async (req, res) => {
  const gc = store.state.giftCards.find((g) => g.id === req.params.id);
  if (!gc) return res.status(404).json({ error: 'Gift card not found.' });
  const resp = await runGiftCardAdapter({ action: 'balance', code: gc.code, pin: gc.pin });
  gc.lastCheckedAt = new Date().toISOString();
  if (resp.ok && typeof resp.parsedBalance === 'number' && Number.isFinite(resp.parsedBalance)) {
    gc.balance = Math.max(0, Math.round(resp.parsedBalance * 100) / 100);
    if (gc.balance <= 0) gc.status = 'depleted';
    else if (gc.status === 'depleted') gc.status = 'available';
  }
  gc.history.unshift({
    at: gc.lastCheckedAt,
    event: resp.ok ? 'BALANCE_CHECK_OK' : 'BALANCE_CHECK_ERR',
    note: resp.message || `HTTP ${resp.status || 'ERR'}`
  });
  store.save();
  emitAdminEvent('gift_cards_updated');
  res.json({ ...resp, giftCard: store.sanitizeGiftCardForAdmin(gc) });
});
app.get('/api/admin/gift-cards/:id/reveal-pin', requireAdmin, (req, res) => {
  const gc = store.state.giftCards.find((g) => g.id === req.params.id);
  if (!gc) return res.status(404).json({ error: 'Gift card not found.' });
  res.json({ ok: true, id: gc.id, code: gc.code, pin: gc.pin || '', balance: gc.balance });
});
app.post('/api/admin/gift-cards/test-adapter', requireAdmin, async (req, res) => {
  const { action, code, pin, amount, cartId, storeId, accountId } = req.body || {};
  const acc = accountId ? store.state.accounts.find((a) => a.id === accountId) : null;
  const resp = await runGiftCardAdapter({
    action: action === 'apply' ? 'apply' : 'balance',
    code: String(code || '').trim(),
    pin: String(pin || '').trim(),
    amount: amount !== undefined && amount !== '' ? Number(amount) : undefined,
    cartId: String(cartId || acc?.cartId || '').trim(),
    storeId: String(storeId || acc?.selectedStore?.storeId || '').trim(),
    sessionToken: acc?.sessionToken || ''
  });
  res.status(resp.ok ? 200 : resp.status && resp.status >= 400 ? resp.status : 400).json(resp);
});
app.delete('/api/admin/gift-cards/:id', requireAdmin, (req, res) => {
  store.state.giftCards = store.state.giftCards.filter((g) => g.id !== req.params.id);
  store.save();
  emitAdminEvent('gift_cards_updated');
  res.json({ ok: true });
});

app.get('/api/admin/wallet-requests', requireAdmin, (_req, res) => {
  res.json({
    requests: [...store.state.walletRequests].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
    users: store.state.users.map((u) => ({ id: u.id, name: u.name, email: u.email, role: u.role, walletBalance: u.walletBalance })),
    upiId: store.state.settings.upiId,
    upiName: store.state.settings.upiName
  });
});
app.post('/api/admin/wallet-requests/:id/decision', requireAdmin, async (req, res) => {
  const wr = store.state.walletRequests.find((r) => r.id === req.params.id);
  if (!wr || wr.status !== 'pending') return res.status(400).json({ error: 'Pending request not found.' });
  const action = req.body?.action === 'approve' ? 'approved' : 'rejected';
  if (action === 'approved' && wr.purpose === 'order_payment' && wr.orderId) {
    const order = store.state.orders.find((o) => o.id === wr.orderId);
    if (order && (order.status === 'CANCELLED' || order.paymentStatus === 'refunded')) {
      return res.status(400).json({ error: `Order ${order.orderCode} is already cancelled/refunded.` });
    }
  }
  wr.status = action;
  wr.adminNote = String(req.body?.note || '').slice(0, 200);
  wr.updatedAt = new Date().toISOString();
  let dispatch = null;
  let dispatchError = null;
  if (wr.status === 'approved') {
    if (wr.purpose === 'wallet_deposit') {
      store.adjustWallet(wr.userId, wr.amount, `Approved QR Deposit (UTR: ${wr.utr || 'verified'})`, wr.id);
    } else if (wr.purpose === 'order_payment' && wr.orderId) {
      const order = store.state.orders.find((o) => o.id === wr.orderId);
      if (order) {
        order.paymentStatus = 'confirmed';
        if (order.status === 'PENDING_PAYMENT') order.status = 'PAYMENT_CONFIRMED';
        for (const leg of order.legs) if (leg.status === 'PENDING_PAYMENT') leg.status = 'PAYMENT_CONFIRMED';
        engineEvents.emit('event', { type: 'order_update', orderId: order.id, userId: order.userId, status: order.status });
        if (req.body?.autoDispatch) {
          try {
            dispatch = await dispatchOrderBatch(order.id);
          } catch (err) {
            dispatchError = err.message;
          }
        }
      }
    }
  }
  store.save();
  engineEvents.emit('event', { type: 'wallet_decision', userId: wr.userId, requestId: wr.id, status: wr.status });
  res.json({ ok: true, request: wr, ...(dispatch ? { dispatch } : {}), ...(dispatchError ? { dispatchError } : {}) });
});
app.post('/api/admin/users/:id/wallet-adjust', requireAdmin, (req, res) => {
  const delta = Number(req.body?.amount || 0);
  if (!Number.isFinite(delta) || delta === 0) return res.status(400).json({ error: 'Non-zero amount required.' });
  try {
    const out = store.adjustWallet(req.params.id, delta, String(req.body?.note || 'Admin adjustment').slice(0, 140), req.user.email);
    res.json({ ok: true, user: out.user, entry: out.entry });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Admin Connections, Proxy, MCP Tool Runner, Menu Import & Health
app.get('/api/admin/connections', requireAdmin, (_req, res) => {
  const s = store.state.settings;
  res.json({
    settings: {
      mcpEndpoint: s.mcpEndpoint,
      proxyUrlPreview: maskProxyUrl(s.proxyUrl),
      proxyConfigured: Boolean(s.proxyUrl),
      proxyEnabled: s.proxyEnabled,
      speedMode: s.speedMode || 'auto',
      menuAutoSync: s.menuAutoSync !== false,
      menuTtlSeconds: s.menuTtlSeconds,
      upiId: s.upiId,
      upiName: s.upiName,
      rateLimits: s.rateLimits,
      bulkDefaults: s.bulkDefaults,
      webAdapters: s.webAdapters
    },
    mcpTools: getLiveToolsSpec(),
    liveSchemaLoaded: hasLiveToolsSchema(),
    mcpDebugLog: getMcpDebugLog(),
    lastProbe: getLastProbeResult(),
    usage: store.ensureDailyUsage(),
    rateLimit: getRateLimitSnapshot(),
    speed: getSpeedTelemetry(),
    tuning: getRecommendedDispatchTuning(),
    logs: store.state.proxyLogs.slice(0, 60)
  });
});

app.get('/api/admin/speed-stats', requireAdmin, (_req, res) => {
  res.json({ ok: true, speed: getSpeedTelemetry(), tuning: getRecommendedDispatchTuning() });
});

app.put('/api/admin/speed-mode', requireAdmin, (req, res) => {
  const mode = String(req.body?.speedMode || '').toLowerCase();
  if (!['auto', 'turbo', 'balanced', 'safe'].includes(mode)) {
    return res.status(400).json({ error: 'speedMode must be auto, turbo, balanced, or safe.' });
  }
  store.state.settings.speedMode = mode;
  store.save();
  emitAdminEvent('settings_updated', { speedMode: mode });
  res.json({ ok: true, speedMode: mode, speed: getSpeedTelemetry(), tuning: getRecommendedDispatchTuning() });
});

app.post('/api/admin/speed-stats/reset', requireAdmin, (_req, res) => {
  const speed = resetSpeedTelemetry();
  res.json({ ok: true, speed, tuning: getRecommendedDispatchTuning() });
});

app.put('/api/admin/settings', requireAdmin, (req, res) => {
  const b = req.body || {};
  const s = store.state.settings;
  if (b.proxyUrl !== undefined && b.proxyUrl !== '***KEEP***') {
    const trimmed = String(b.proxyUrl).trim();
    if (trimmed) {
      try {
        const u = new URL(trimmed);
        if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Must start with http:// or https://');
      } catch (err) {
        return res.status(400).json({ error: `Invalid proxy URL: ${err.message}` });
      }
    }
    s.proxyUrl = trimmed;
  }
  if (b.mcpEndpoint) {
    try {
      const u = new URL(String(b.mcpEndpoint).trim());
      if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Must start with http:// or https://');
      s.mcpEndpoint = u.toString();
    } catch (err) {
      return res.status(400).json({ error: `Invalid MCP endpoint URL: ${err.message}` });
    }
  }
  if (b.proxyEnabled !== undefined) s.proxyEnabled = Boolean(b.proxyEnabled);
  if (b.speedMode !== undefined && ['auto', 'turbo', 'balanced', 'safe'].includes(String(b.speedMode))) {
    s.speedMode = String(b.speedMode);
  }
  if (b.menuAutoSync !== undefined) s.menuAutoSync = Boolean(b.menuAutoSync);
  if (b.menuTtlSeconds !== undefined) s.menuTtlSeconds = Math.max(60, Math.min(3600, Number(b.menuTtlSeconds)));
  if (b.upiId !== undefined) s.upiId = String(b.upiId).trim();
  if (b.upiName !== undefined) s.upiName = String(b.upiName).trim();
  if (b.rateLimits) {
    s.rateLimits = {
      ...s.rateLimits,
      userPerMinute: Math.max(5, Number(b.rateLimits.userPerMinute || s.rateLimits.userPerMinute)),
      globalPerMinute: Math.max(10, Number(b.rateLimits.globalPerMinute || s.rateLimits.globalPerMinute)),
      dailyProxyRequests: Math.max(50, Number(b.rateLimits.dailyProxyRequests || s.rateLimits.dailyProxyRequests)),
      dailyProxyMB: Math.max(10, Number(b.rateLimits.dailyProxyMB || s.rateLimits.dailyProxyMB)),
      supportMsgsPerMinute: Math.max(1, Number(b.rateLimits.supportMsgsPerMinute || s.rateLimits.supportMsgsPerMinute)),
      supportImagesPerHour: Math.max(1, Number(b.rateLimits.supportImagesPerHour || s.rateLimits.supportImagesPerHour))
    };
  }
  if (b.bulkDefaults) {
    s.bulkDefaults = {
      ...s.bulkDefaults,
      concurrency: Math.max(1, Math.min(10, Number(b.bulkDefaults.concurrency || 3))),
      delayMs: Math.max(0, Math.min(5000, Number(b.bulkDefaults.delayMs ?? 450))),
      autoAssignSession: Boolean(b.bulkDefaults.autoAssignSession ?? true),
      autoApplyPromo: Boolean(b.bulkDefaults.autoApplyPromo ?? true),
      autoApplyGiftCard: Boolean(b.bulkDefaults.autoApplyGiftCard ?? true),
      splitPerItemOrCombo: Boolean(b.bulkDefaults.splitPerItemOrCombo ?? true),
      sessionStrategy: ['least_used', 'round_robin', 'category_priority'].includes(b.bulkDefaults.sessionStrategy) ? b.bulkDefaults.sessionStrategy : 'least_used'
    };
  }
  if (b.webAdapters) {
    const wa = { ...s.webAdapters, ...b.webAdapters };
    if (wa.giftCardMethod) {
      const m = String(wa.giftCardMethod).toUpperCase();
      wa.giftCardMethod = ['GET', 'POST', 'PUT'].includes(m) ? m : 'POST';
    }
    if (wa.giftCardHeadersJson !== undefined && String(wa.giftCardHeadersJson).trim()) {
      try {
        const parsed = JSON.parse(wa.giftCardHeadersJson);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Must be a JSON object');
        }
      } catch (err) {
        return res.status(400).json({ error: `Invalid Gift Card Headers JSON: ${err.message}` });
      }
    }
    s.webAdapters = wa;
  }
  resetProxyAgent();
  closeMcpTransportSession();
  store.save();
  emitAdminEvent('settings_updated');
  emitHealthEvent();
  res.json({ ok: true, settings: { ...s, proxyUrl: undefined, proxyUrlPreview: maskProxyUrl(s.proxyUrl) }, speed: getSpeedTelemetry(), tuning: getRecommendedDispatchTuning() });
});

app.post('/api/admin/connections/probe', requireAdmin, async (_req, res) => res.json(await probeConnection('admin_bypass')));

app.post('/api/admin/connections/run-tool', requireAdmin, async (req, res) => {
  const { toolName, args, accountId } = req.body || {};
  if (!toolName) return res.status(400).json({ error: 'toolName required.' });
  const account = accountId ? store.state.accounts.find((a) => a.id === accountId) : null;
  try {
    const resp = await callDominosTool(toolName, args || {}, account, { userId: 'admin_bypass' });
    res.json({ ...resp, toolSchemaInfo: getToolDebugInfo(toolName) });
  } catch (err) {
    res.status(err.status || 502).json({
      error: err.message,
      code: err.code || 'TOOL_ERROR',
      argsSent: err.argsSent || null,
      toolSchemaInfo: err.toolSchemaInfo || getToolDebugInfo(toolName),
      data: err.data || null
    });
  }
});

app.get('/api/admin/menu/status', requireAdmin, (_req, res) => {
  const cachedFiles = fs.existsSync(CATALOG_IMG_DIR) ? fs.readdirSync(CATALOG_IMG_DIR).filter((f) => !f.endsWith('.tmp')) : [];
  const seenStores = new Set();
  const stores = [];
  for (const [k, m] of Object.entries(store.state.menuCache || {})) {
    const id = String(m?.store?.storeId || m?.store?.cacheKey || k || '').trim();
    if (!id || seenStores.has(id)) continue;
    seenStores.add(id);
    stores.push({
      storeId: m.store?.storeId || id,
      cacheKey: m.store?.cacheKey || k,
      storeName: m.store?.name,
      source: m.source,
      availableCount: m.items?.length || 0,
      categoriesCount: m.categories?.length || 0,
      capturedImagesCount: m.capturedImagesCount || 0,
      assignedSessionLabel: m.assignedSessionLabel || null,
      removedUnavailable: m.removedUnavailable || [],
      syncedAt: m.syncedAt
    });
  }
  res.json({ stores, capturedImages: cachedFiles.map((f) => `/catalog-images/${f}`), overrides: store.state.settings.imageOverrides || {} });
});

app.post('/api/admin/menu/upload-image', requireAdmin, upload.single('image'), (req, res) => {
  const rawSku = String(req.body?.skuId || '').trim();
  if (!rawSku || !req.file) return res.status(400).json({ error: 'SKU ID and image file are required.' });
  const fileBase = makeSafeSkuFileBase(rawSku);
  const ext = path.extname(req.file.filename).toLowerCase() || '.jpg';
  const targetName = `${fileBase}${ext}`;
  fs.renameSync(req.file.path, path.join(CATALOG_IMG_DIR, targetName));
  if (!store.state.settings.imageOverrides) store.state.settings.imageOverrides = {};
  const publicUrl = `/catalog-images/${targetName}`;
  store.state.settings.imageOverrides[rawSku] = publicUrl;
  store.state.settings.imageOverrides[fileBase] = publicUrl;
  for (const menu of Object.values(store.state.menuCache || {})) {
    for (const it of menu.items || []) {
      if (String(it.skuId) === rawSku || makeSafeSkuFileBase(it.skuId) === fileBase) {
        it.image = publicUrl;
        it.imageCaptured = true;
      }
    }
  }
  store.save();
  res.json({ ok: true, skuId: rawSku, imageUrl: publicUrl });
});

app.post('/api/admin/menu/import-json', requireAdmin, async (req, res) => {
  try {
    const { storeInfo, rawProducts, rawCombos, rawBestsellers } = req.body || {};
    if (!storeInfo?.storeId) return res.status(400).json({ error: 'storeInfo.storeId is required for a live menu snapshot.' });
    const normalized = normalizeLiveMcpMenu({ store: { deliverable: true, isOpen: true, ...storeInfo }, rawProducts, rawCombos, rawBestsellers });
    await captureAndCacheMenuImages(normalized, 'admin_bypass');
    store.state.menuCache[storeInfo.storeId] = normalized;
    store.save();
    res.json({ ok: true, menu: normalized });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/admin/health-check', requireAdmin, (_req, res) => {
  const mem = process.memoryUsage();
  const rl = getRateLimitSnapshot();
  const engine = getEngineTelemetry();
  const autoSync = getAutoSyncStatus();
  const lastProbe = getLastProbeResult();
  const debugLog = getMcpDebugLog();
  const lastCall = debugLog[0] || null;
  const schemaLoaded = hasLiveToolsSchema();
  const accs = store.state.accounts;
  const activeCount = accs.filter((a) => a.status === 'active' && a.sessionToken).length;
  const sp = rl.speed || {};
  const checkDir = (dir) => { try { fs.accessSync(dir, fs.constants.W_OK); return true; } catch { return false; } };
  const checks = [
    { name: 'Server & Memory', status: mem.heapUsed / 1024 / 1024 < 380 ? 'healthy' : 'warn', detail: `Heap ${(mem.heapUsed / 1024 / 1024).toFixed(1)} MB · RSS ${(mem.rss / 1024 / 1024).toFixed(1)} MB · Uptime ${Math.floor(process.uptime())}s · ${sseClients.size} live SSE` },
    { name: 'Speed & Pooling (Direct vs Proxy)', status: 'healthy', detail: `Keep-alive 32 sockets · Direct avg: ${sp.directAvgMs ?? '—'}ms (${sp.directCount || 0} calls) · Proxy avg: ${sp.proxyAvgMs ?? '—'}ms (${sp.proxyCount || 0} calls)` },
    { name: 'Live Geocoder & Pincode API', status: 'healthy', detail: 'India Post 6-digit pincode API + OpenStreetMap + Open-Meteo active (real coordinates).' },
    { name: 'Real Session Pool', status: activeCount > 0 ? 'healthy' : 'warn', detail: `${activeCount} active OTP-verified / ${accs.length} total · ${engine.busySessionsCount} locked · ${engine.closedSessionsCount} auto-closed` },
    { name: 'Live Order Queue', status: engine.queuedLegsCount < 25 ? 'healthy' : 'warn', detail: `${engine.activeBatches} active batch(es) · ${engine.queuedLegsCount} queued leg(s) · Adaptive burst scaling enabled` },
    {
      name: 'Proxy & Quotas',
      status: rl.proxyEnabled
        ? 'healthy'
        : lastProbe?.ok
        ? 'healthy'
        : lastProbe?.mode === 'cloudfront_blocked'
        ? 'error'
        : 'warn',
      detail: rl.proxyEnabled
        ? `Proxy active (${rl.proxyPreview}) · ${rl.dailyRequestsUsed}/${rl.dailyRequestsLimit} reqs · ${rl.dailyMBUsed}/${rl.dailyMBLimit} MB`
        : lastProbe?.ok
        ? `Direct IP verified (no proxy needed) · ${rl.dailyRequestsUsed}/${rl.dailyRequestsLimit} reqs · ${rl.dailyMBUsed}/${rl.dailyMBLimit} MB`
        : lastProbe?.mode === 'cloudfront_blocked'
        ? `Direct IP blocked by Domino's CloudFront (HTTP 403${lastProbe?.cfPop ? `, POP ${lastProbe.cfPop}` : ''}).`
        : 'Direct mode (no proxy). Click Test Live MCP to check whether this IP reaches Domino\'s directly.'
    },
    { name: "Domino's MCP Connector", status: lastProbe?.ok ? 'healthy' : lastProbe?.mode === 'cloudfront_blocked' ? 'error' : 'warn', detail: `${lastProbe ? `[${lastProbe.mode}] ${lastProbe.message} (${lastProbe.latencyMs}ms)` : 'Not probed yet — click Test Live MCP.'} · Live schemas: ${schemaLoaded ? 'LOADED' : 'not loaded'}` },
    { name: 'Last Live MCP Exchange', status: lastCall ? (lastCall.ok ? 'healthy' : 'warn') : 'warn', detail: lastCall ? `${lastCall.tool} (${lastCall.ok ? 'ok' : 'err'}, ${lastCall.latencyMs}ms): ${String(lastCall.responsePreview || '').slice(0, 140)}` : 'No live MCP tool calls recorded yet.' },
    { name: 'Menu & Price Auto-Sync', status: autoSync.enabled ? 'healthy' : 'warn', detail: `${autoSync.enabled ? 'Active' : 'Paused'} · Every ${autoSync.intervalSeconds}s · ${Object.keys(store.state.menuCache || {}).length} live store(s) cached` },
    { name: 'Storage & Image Cache', status: checkDir(UPLOAD_DIR) && checkDir(CATALOG_IMG_DIR) ? 'healthy' : 'error', detail: `uploads/ & catalog/ writable · UPI configured: ${store.state.settings.upiId ? 'yes' : 'no'}` }
  ];
  res.json({ ok: true, checkedAt: new Date().toISOString(), overall: checks.some((c) => c.status === 'error') ? 'degraded' : checks.some((c) => c.status === 'warn') ? 'attention' : 'healthy', checks, engine, autoSync, rateLimit: rl });
});

let egressCache = { at: 0, proxyKey: '', data: null };

async function fetchCurrentEgress(force = false) {
  const proxyKey = store.state.settings.proxyEnabled ? store.state.settings.proxyUrl : 'direct';
  if (!force && egressCache.data && egressCache.proxyKey === proxyKey && Date.now() - egressCache.at < 60_000) {
    return egressCache.data;
  }
  const res = await proxiedFetch('https://ipinfo.io/json', { method: 'GET', headers: { Accept: 'application/json' } }, {
    userId: 'admin_bypass',
    endpoint: 'egress-check',
    timeoutMs: 8000
  });
  let parsed = {};
  try { parsed = JSON.parse(res.text()); } catch {}
  const data = {
    ip: parsed.ip || null,
    country: parsed.country || null,
    region: parsed.region || null,
    city: parsed.city || null,
    org: parsed.org || null,
    viaProxy: res.viaProxy,
    proxyPreview: maskProxyUrl(store.state.settings.proxyUrl),
    checkedAt: new Date().toISOString()
  };
  egressCache = { at: Date.now(), proxyKey, data };
  return data;
}

app.get('/api/admin/egress-info', requireAdmin, async (req, res) => {
  try {
    res.json({ ok: true, egress: await fetchCurrentEgress(req.query.refresh === '1') });
  } catch (err) {
    res.status(err.status || 502).json({ ok: false, error: err.message, code: err.code || 'EGRESS_CHECK_FAILED' });
  }
});

app.post('/api/admin/proxy/quick-opt-in', requireAdmin, async (req, res) => {
  const mode = req.body?.mode === 'direct' ? 'direct' : 'proxy';
  const s = store.state.settings;
  if (mode === 'direct') {
    s.proxyEnabled = false;
  } else {
    const raw = String(req.body?.proxyUrl || '').trim();
    if (!raw) return res.status(400).json({ error: 'Enter your authorized Indian HTTP/HTTPS proxy URL (e.g. http://user:pass@host:port).' });
    try {
      const u = new URL(raw);
      if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Must start with http:// or https://');
    } catch (err) {
      return res.status(400).json({ error: `Invalid proxy URL: ${err.message}` });
    }
    s.proxyUrl = raw;
    s.proxyEnabled = true;
  }
  resetProxyAgent();
  closeMcpTransportSession();
  egressCache = { at: 0, proxyKey: '', data: null };
  store.save();

  let egress = null;
  let egressError = null;
  try { egress = await fetchCurrentEgress(true); } catch (err) { egressError = err.message; }
  const probe = await probeConnection('admin_bypass');
  res.json({
    ok: true,
    proxyEnabled: s.proxyEnabled,
    proxyPreview: maskProxyUrl(s.proxyUrl),
    egress,
    egressError,
    probe
  });
});

// Express 5 JSON Error Handler (multer size/type errors, malformed JSON, unexpected errors)
app.use((err, _req, res, _next) => {
  if (err?.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({ error: 'Uploaded image exceeds the 4 MB limit.', code: 'FILE_TOO_LARGE' });
  }
  if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    return res.status(400).json({ error: 'Invalid JSON request body.', code: 'INVALID_JSON' });
  }
  const status = Number(err?.status) || 400;
  console.error('Unhandled request error:', err?.message || err);
  res.status(status).json({ error: err?.message || 'Unexpected server error.', code: err?.code || 'SERVER_ERROR' });
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason?.message || reason);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err?.message || err);
});

app.listen(PORT, HOST, () => {
  startMenuAutoSyncScheduler();
  console.log(`S Domino's Ordering (REAL-DATA ONLY) running at http://localhost:${PORT}`);
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) {
        console.log(`  LAN / IP access: http://${ni.address}:${PORT}`);
      }
    }
  }
});
