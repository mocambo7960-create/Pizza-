import fs from 'node:fs';
import path from 'node:path';
import { store, UPLOAD_DIR } from './store.js';
import { proxiedFetch, maskProxyUrl, isAllowedImageUrl } from './proxy.js';
import { searchIndiaPlaces, reverseGeocodeIndia } from './geocoder.js';
import { MCP_TOOLS_SPEC, normalizeLiveMcpMenu, extractList } from './catalog.js';

export const CATALOG_IMG_DIR = path.join(UPLOAD_DIR, 'catalog');
fs.mkdirSync(CATALOG_IMG_DIR, { recursive: true });

let mcpSessionHeader = null;
let mcpInitialized = false;
let lastProbeResult = null;
let autoSyncTimer = null;
let lastAutoSyncAt = null;
let lastAutoSyncSummary = null;

function mimeToExt(ct = '') {
  if (ct.includes('png')) return 'png';
  if (ct.includes('webp')) return 'webp';
  if (ct.includes('gif')) return 'gif';
  return 'jpg';
}

export function closeMcpTransportSession() {
  const hadSession = Boolean(mcpSessionHeader || mcpInitialized);
  mcpSessionHeader = null;
  mcpInitialized = false;
  return { closed: hadSession, at: new Date().toISOString() };
}

export function getAutoSyncStatus() {
  return {
    enabled: Boolean(store.state.settings.menuAutoSync !== false),
    intervalSeconds: Number(store.state.settings.menuTtlSeconds || 180),
    lastAutoSyncAt,
    lastAutoSyncSummary,
    hasActiveMcpSession: Boolean(mcpSessionHeader)
  };
}

export function startMenuAutoSyncScheduler() {
  if (autoSyncTimer) clearInterval(autoSyncTimer);
  const intervalMs = Math.max(60_000, Number(store.state.settings.menuTtlSeconds || 180) * 1000);
  autoSyncTimer = setInterval(async () => {
    if (store.state.settings.menuAutoSync === false) return;
    const storeIds = Object.keys(store.state.menuCache || {}).filter((k) => k && k !== 'NONE');
    if (!storeIds.length) return;
    let refreshed = 0;
    let priceChanges = 0;
    for (const sid of storeIds.slice(0, 5)) {
      try {
        const prev = store.state.menuCache[sid];
        if (!prev?.store?.storeId) continue;
        const prevPrices = new Map((prev?.items || []).map((i) => [i.skuId, i.basePrice]));
        const next = await syncLiveMenuForStore(prev.store, { forceRefresh: true, userId: 'system_autosync' });
        refreshed += 1;
        for (const it of next.items || []) {
          if (prevPrices.has(it.skuId) && prevPrices.get(it.skuId) !== it.basePrice) priceChanges += 1;
        }
      } catch {
        // Record honestly; never fabricate data
      }
    }
    lastAutoSyncAt = new Date().toISOString();
    lastAutoSyncSummary = `Attempted refresh for ${refreshed}/${Math.min(5, storeIds.length)} live store(s); ${priceChanges} price delta(s) detected.`;
  }, intervalMs);
  autoSyncTimer.unref?.();
}

export async function captureAndCacheMenuImages(menu, userId = 'system') {
  if (!menu?.items?.length) return menu;
  const overrides = store.state.settings.imageOverrides || {};
  let capturedCount = 0;

  for (const item of menu.items) {
    if (overrides[item.skuId]) {
      item.image = overrides[item.skuId];
      continue;
    }
    const rawUrl = item.rawImageUrl;
    if (!rawUrl || !isAllowedImageUrl(rawUrl)) continue;
    const safeSku = String(item.skuId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
    const existing = ['jpg', 'png', 'webp', 'gif']
      .map((ext) => path.join(CATALOG_IMG_DIR, `${safeSku}.${ext}`))
      .find((fp) => fs.existsSync(fp));
    if (existing) {
      item.image = `/catalog-images/${path.basename(existing)}`;
      continue;
    }
    try {
      const resp = await proxiedFetch(rawUrl, { method: 'GET' }, {
        userId,
        endpoint: `image-capture:${safeSku}`,
        timeoutMs: 10_000
      });
      const ct = resp.headers.get('content-type') || '';
      if (resp.ok && ct.startsWith('image/') && resp.buffer.byteLength <= 5 * 1024 * 1024) {
        const ext = mimeToExt(ct);
        const filename = `${safeSku}.${ext}`;
        fs.writeFileSync(path.join(CATALOG_IMG_DIR, filename), resp.buffer);
        item.image = `/catalog-images/${filename}`;
        item.imageCaptured = true;
        capturedCount += 1;
      }
    } catch {
      // Keep proxied image URL if local capture fails
    }
  }
  menu.capturedImagesCount = capturedCount;
  return menu;
}

function parseMcpResponseBody(rawText, contentType = '') {
  if (!rawText) return null;
  if (contentType.includes('text/event-stream') || rawText.trim().startsWith('event:') || rawText.trim().startsWith('data:')) {
    const lines = rawText.split(/\r?\n/);
    let lastJson = null;
    for (const line of lines) {
      if (line.startsWith('data:')) {
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          lastJson = JSON.parse(payload);
        } catch {
          // ignore non-json SSE keepalive
        }
      }
    }
    if (lastJson) return lastJson;
  }
  try {
    return JSON.parse(rawText);
  } catch {
    return { raw: rawText.slice(0, 1000) };
  }
}

export async function mcpJsonRpc(method, params = {}, meta = {}, isNotification = false) {
  const endpoint = store.state.settings.mcpEndpoint || 'https://genai-prod-ext.dominos.co.in/order-mcp/mcp';
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'User-Agent': 's-dominos-ordering/1.2'
  };
  if (mcpInitialized && method !== 'initialize') {
    headers['MCP-Protocol-Version'] = '2025-03-26';
  }
  if (mcpSessionHeader) headers['Mcp-Session-Id'] = mcpSessionHeader;

  const payload = isNotification
    ? { jsonrpc: '2.0', method, params }
    : { jsonrpc: '2.0', id: Date.now(), method, params };

  const res = await proxiedFetch(endpoint, { method: 'POST', headers, body: JSON.stringify(payload) }, {
    userId: meta.userId || 'system',
    endpoint: `mcp:${method}${params?.name ? '/' + params.name : ''}`,
    timeoutMs: meta.timeoutMs || 18_000
  });

  const newSession = res.headers.get('mcp-session-id');
  if (newSession) mcpSessionHeader = newSession;

  if (res.status === 403) {
    const cfPop = res.headers.get('x-amz-cf-pop') || '';
    const cfId = res.headers.get('x-amz-cf-id') || '';
    const cfCache = res.headers.get('x-cache') || '';
    const popNote = cfPop ? ` [POP: ${cfPop}]` : '';
    const err = new Error(`Domino's CloudFront returned HTTP 403 (${cfCache || 'Request blocked'})${popNote}. Check VPN/WARP/IPv6 or configure an authorized Indian HTTP/HTTPS proxy URL in Admin Panel → Proxy & MCP Lab.`);
    err.code = 'CLOUDFRONT_BLOCKED';
    err.status = 403;
    err.cfPop = cfPop;
    err.cfId = cfId;
    err.cfCache = cfCache;
    err.latencyMs = res.latencyMs;
    throw err;
  }
  if (res.status === 407) {
    const err = new Error('Proxy authentication failed (HTTP 407). Check the username/password in Admin Panel → Proxy & MCP Lab.');
    err.code = 'PROXY_AUTH_FAILED';
    err.status = 407;
    err.latencyMs = res.latencyMs;
    throw err;
  }
  if (res.status === 404 && mcpSessionHeader && method !== 'initialize') {
    const err = new Error('MCP session expired on Domino\'s server (HTTP 404).');
    err.code = 'MCP_SESSION_STALE';
    err.status = 404;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(`Domino's MCP returned HTTP ${res.status}`);
    err.code = res.status === 401 ? 'SESSION_EXPIRED' : res.status === 429 ? 'RATE_LIMITED' : 'UPSTREAM_ERROR';
    err.status = res.status;
    err.body = res.text().slice(0, 500);
    throw err;
  }

  if (isNotification) return { result: null, latencyMs: res.latencyMs, viaProxy: res.viaProxy };

  const ct = res.headers.get('content-type') || '';
  const parsed = parseMcpResponseBody(res.text(), ct);
  if (parsed?.error) {
    const msg = parsed.error.message || 'MCP RPC error';
    const err = new Error(msg);
    err.code = /mcp-session-id|unknown session|invalid session/i.test(msg)
      ? 'MCP_SESSION_STALE'
      : /sessionToken|unauthoriz|expired|401/i.test(msg)
      ? 'SESSION_EXPIRED'
      : 'MCP_RPC_ERROR';
    err.rpcError = parsed.error;
    throw err;
  }
  return { result: parsed?.result ?? parsed, latencyMs: res.latencyMs, viaProxy: res.viaProxy };
}

let inFlightInit = null;

export async function ensureMcpInitialized(meta = {}) {
  if (mcpInitialized && mcpSessionHeader) return;
  if (inFlightInit) return await inFlightInit;
  inFlightInit = (async () => {
    const initRes = await mcpJsonRpc(
      'initialize',
      {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 's-dominos-ordering', version: '1.2.0' }
      },
      meta
    );
    // Complete Streamable HTTP MCP handshake notification (best-effort)
    try {
      await mcpJsonRpc('notifications/initialized', {}, meta, true);
    } catch {
      // Some servers accept calls immediately after initialize
    }
    mcpInitialized = true;
    return initRes;
  })();
  try {
    return await inFlightInit;
  } finally {
    inFlightInit = null;
  }
}

export async function probeConnection(userId = 'admin_bypass') {
  const started = Date.now();
  try {
    closeMcpTransportSession();
    await ensureMcpInitialized({ userId });
    const toolsResp = await mcpJsonRpc('tools/list', {}, { userId });
    const liveTools = toolsResp.result?.tools || [];
    lastProbeResult = {
      ok: true,
      mode: 'live_mcp',
      status: 200,
      latencyMs: Date.now() - started,
      viaProxy: toolsResp.viaProxy,
      proxy: maskProxyUrl(store.state.settings.proxyUrl),
      toolCount: liveTools.length,
      tools: liveTools.map((t) => t.name),
      checkedAt: new Date().toISOString(),
      message: `Connected live to Domino's India MCP (${liveTools.length} tools verified).`
    };
  } catch (err) {
    lastProbeResult = {
      ok: false,
      mode: err.code === 'CLOUDFRONT_BLOCKED' ? 'cloudfront_blocked' : 'unreachable',
      status: err.status || 0,
      cfPop: err.cfPop || null,
      cfId: err.cfId || null,
      latencyMs: Date.now() - started,
      viaProxy: Boolean(store.state.settings.proxyEnabled && store.state.settings.proxyUrl),
      proxy: maskProxyUrl(store.state.settings.proxyUrl),
      toolCount: MCP_TOOLS_SPEC.length,
      checkedAt: new Date().toISOString(),
      message: err.message
    };
  }
  return lastProbeResult;
}

export function getLastProbeResult() {
  return lastProbeResult;
}

function unwrapToolPayload(result) {
  if (!result) return null;
  if (Array.isArray(result.content)) {
    const textPart = result.content.find((c) => c.type === 'text' && c.text);
    if (textPart) {
      try {
        return JSON.parse(textPart.text);
      } catch {
        return { text: textPart.text };
      }
    }
  }
  return result.structuredContent || result;
}

function assertToolNotError(result, toolName) {
  if (!result || result.isError !== true) return;
  const payload = unwrapToolPayload(result);
  const rawMsg =
    (typeof payload === 'object' && (payload?.error || payload?.message || payload?.text)) ||
    (typeof payload === 'string' ? payload : `Domino's tool "${toolName}" returned an error.`);
  const msg = String(rawMsg).slice(0, 400);
  const err = new Error(msg);
  err.code = /sessionToken|unauthoriz|expired|login required|401/i.test(msg)
    ? 'SESSION_EXPIRED'
    : /invalid otp|wrong otp|otp/i.test(msg)
    ? 'OTP_ERROR'
    : 'TOOL_ERROR';
  err.status = err.code === 'SESSION_EXPIRED' ? 401 : 400;
  err.data = payload;
  throw err;
}

export async function callDominosTool(toolName, args = {}, account = null, meta = {}) {
  await ensureMcpInitialized(meta);
  const finalArgs = { ...args };
  if (account?.sessionToken && toolName !== 'manage-auth-otp') {
    finalArgs.sessionToken = account.sessionToken;
  }

  try {
    const { result, latencyMs, viaProxy } = await mcpJsonRpc(
      'tools/call',
      { name: toolName, arguments: finalArgs },
      meta
    );
    assertToolNotError(result, toolName);
    return { ok: true, data: unwrapToolPayload(result), latencyMs, viaProxy, source: 'live_mcp' };
  } catch (err) {
    // Auto-recover ONCE if Domino's invalidated the transport Mcp-Session-Id
    if (err.code === 'MCP_SESSION_STALE' && !meta._retriedStaleSession) {
      closeMcpTransportSession();
      return await callDominosTool(toolName, args, account, { ...meta, _retriedStaleSession: true });
    }
    if (err.code === 'SESSION_EXPIRED' && account?.sessionToken && toolName !== 'refresh-auth-token') {
      try {
        const refreshed = await mcpJsonRpc(
          'tools/call',
          { name: 'refresh-auth-token', arguments: { sessionToken: account.sessionToken } },
          meta
        );
        assertToolNotError(refreshed.result, 'refresh-auth-token');
        const rData = unwrapToolPayload(refreshed.result);
        if (rData?.sessionToken) {
          account.sessionToken = rData.sessionToken;
          account.lastRefreshedAt = new Date().toISOString();
          account.status = 'active';
          account.lastError = '';
          store.saveSoon();
          finalArgs.sessionToken = rData.sessionToken;
          const retry = await mcpJsonRpc('tools/call', { name: toolName, arguments: finalArgs }, meta);
          assertToolNotError(retry.result, toolName);
          return { ok: true, data: unwrapToolPayload(retry.result), latencyMs: retry.latencyMs, viaProxy: retry.viaProxy, source: 'live_mcp', refreshed: true };
        }
      } catch (refreshErr) {
        account.status = 'expired';
        account.lastError = `Token refresh failed: ${refreshErr.message}`;
        store.saveSoon();
      }
      account.status = 'expired';
      account.lastError = err.message;
      store.saveSoon();
    }
    throw err;
  }
}

function getAnyActiveSession() {
  return store.state.accounts.find((a) => a.status === 'active' && a.sessionToken) || null;
}

/**
 * 100% REAL location & Domino's store resolution:
 * Step 1: Resolve real GPS coordinates / Indian address using India Post, OpenStreetMap, or Open-Meteo.
 * Step 2: Send those real (lat, lng) coordinates directly to Domino's MCP `resolve-delivery-store`.
 * Zero mock stores or mock coordinates anywhere.
 */
export async function resolveStoreLive({ searchQuery, lat, lng, placeId }, userId = 'guest') {
  let geo = null;

  if (lat !== undefined && lng !== undefined && Number.isFinite(Number(lat)) && Number.isFinite(Number(lng))) {
    try {
      geo = await reverseGeocodeIndia(Number(lat), Number(lng));
    } catch {
      geo = {
        placeId: null,
        name: `${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)}`,
        displayName: `Coordinates ${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)}`,
        lat: Number(lat),
        lng: Number(lng),
        city: '',
        pincode: '',
        source: 'browser_gps'
      };
    }
  } else if (searchQuery) {
    const matches = await searchIndiaPlaces(searchQuery, 1);
    if (!matches.length) {
      const err = new Error(`No real Indian location found matching "${searchQuery}". Try a full landmark, locality, or 6-digit pincode.`);
      err.code = 'LOCATION_NOT_FOUND';
      err.status = 404;
      throw err;
    }
    geo = matches[0];
  } else if (!placeId) {
    const err = new Error('Please share your GPS coordinates or search an Indian location.');
    err.code = 'LOCATION_REQUIRED';
    err.status = 400;
    throw err;
  }

  const session = getAnyActiveSession();
  const hasRealCoords = geo && geo.lat !== null && geo.lng !== null && Number.isFinite(Number(geo.lat)) && Number.isFinite(Number(geo.lng));
  const mcpArgs = placeId && !String(placeId).startsWith('osm:') && !String(placeId).startsWith('om:') && !String(placeId).startsWith('pin:')
    ? { placeId }
    : hasRealCoords
    ? { latitude: Number(geo.lat), longitude: Number(geo.lng) }
    : { searchQuery: geo?.pincode || geo?.name || searchQuery };

  try {
    const resp = await callDominosTool('resolve-delivery-store', mcpArgs, session, { userId, highLoadBoost: true });
    const d = resp.data || {};
    const deliverable = d.deliverable !== false && d.isServiceable !== false && Boolean(d.storeId || d.storeCode || d.id);
    const storeInfo = {
      storeId: String(d.storeId || d.storeCode || d.id || ''),
      name: d.storeName || d.name || (deliverable ? "Domino's Store" : 'No nearby store'),
      city: d.city || geo?.city || '',
      pincode: d.pincode || geo?.pincode || '',
      address: d.address || d.storeAddress || geo?.displayName || '',
      lat: hasRealCoords ? Number(geo.lat) : (d.latitude ?? null),
      lng: hasRealCoords ? Number(geo.lng) : (d.longitude ?? null),
      isOpen: d.isOpen !== false,
      deliverable,
      etaMinutes: Number(d.etaMinutes || d.deliveryEta || 0) || null,
      predictions: Array.isArray(d.predictions) ? d.predictions : [],
      source: 'live_mcp',
      raw: d
    };
    return { source: 'live_mcp', geo, store: storeInfo };
  } catch (err) {
    err.geo = geo;
    if (!session && err.code === 'MCP_RPC_ERROR') {
      err.code = 'SESSION_REQUIRED';
      err.status = 401;
      err.message = "Domino's MCP requires an OTP-verified Domino's session token to query store delivery. Add one in Admin Panel → Sessions & Live OTP.";
    }
    throw err;
  }
}

const inFlightMenuSync = new Map();

export function normalizeIndianMobile(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  return digits;
}

export async function syncLiveMenuForStore(storeInfo, { forceRefresh = false, userId = 'guest' } = {}) {
  const key = storeInfo?.storeId;
  if (!key) throw new Error('Valid live Domino\'s storeId is required to sync menu.');

  const cached = store.state.menuCache[key];
  const ttlMs = (store.state.settings.menuTtlSeconds || 180) * 1000;
  if (!forceRefresh && cached && Date.now() - Date.parse(cached.syncedAt) < ttlMs) {
    return { ...cached, fromCache: true };
  }

  // Coalesce concurrent requests for the same store into a SINGLE live Domino's MCP fetch
  if (inFlightMenuSync.has(key)) {
    return await inFlightMenuSync.get(key);
  }

  const job = (async () => {
    const session = getAnyActiveSession();
    const allProducts = [];
    let page = 1;
    const maxPages = 8;
    while (page <= maxPages) {
      const res = await callDominosTool('browse-menu', { showAll: true, page }, session, { userId });
      const list = extractList(res.data);
      if (!list.length) break;
      allProducts.push(...list);
      if (list.length < 15) break;
      page += 1;
    }

    let combos = [];
    let bestsellers = [];
    try {
      const comboRes = await callDominosTool('get-combos', {}, session, { userId });
      combos = extractList(comboRes.data);
    } catch {}
    try {
      const bestRes = await callDominosTool('get-bestsellers', { type: 'BESTSELLER' }, session, { userId });
      bestsellers = extractList(bestRes.data);
    } catch {}

    const normalized = normalizeLiveMcpMenu({
      store: storeInfo,
      rawProducts: allProducts,
      rawCombos: combos,
      rawBestsellers: bestsellers
    });
    await captureAndCacheMenuImages(normalized, userId);
    store.state.menuCache[key] = normalized;
    store.saveSoon();
    return { ...normalized, fromCache: false };
  })();

  inFlightMenuSync.set(key, job);
  try {
    return await job;
  } finally {
    inFlightMenuSync.delete(key);
  }
}

export async function runGiftCardAdapter({ action = 'balance', code, pin, amount, orderId }, userId = 'admin_bypass') {
  const cfg = store.state.settings.webAdapters || {};
  const url = action === 'apply' ? cfg.giftCardApplyUrl : cfg.giftCardBalanceUrl;
  if (!url) {
    return {
      ok: false,
      source: 'not_configured',
      message: `Gift card ${action} REST endpoint is not configured yet. Set it in Admin → Connections & Proxy.`
    };
  }
  let extraHeaders = {};
  try {
    extraHeaders = JSON.parse(cfg.giftCardHeadersJson || '{}');
  } catch {
    extraHeaders = {};
  }
  const payload = { cardNumber: code, pin, amount, orderId, action };
  try {
    const res = await proxiedFetch(
      url,
      {
        method: cfg.giftCardMethod || 'POST',
        headers: { 'Content-Type': 'application/json', ...extraHeaders },
        body: (cfg.giftCardMethod || 'POST').toUpperCase() === 'GET' ? undefined : JSON.stringify(payload)
      },
      { userId, endpoint: `adapter:giftcard-${action}` }
    );
    if (res.status === 403) {
      return {
        ok: false,
        source: 'cloudfront_blocked',
        status: 403,
        message: 'CloudFront HTTP 403 on gift card endpoint. Configure an Indian egress proxy URL.'
      };
    }
    if (res.status === 407) {
      return {
        ok: false,
        source: 'proxy_auth_failed',
        status: 407,
        message: 'Proxy authentication failed (HTTP 407). Check proxy credentials.'
      };
    }
    let json = null;
    try {
      json = JSON.parse(res.text());
    } catch {
      json = { raw: res.text().slice(0, 500) };
    }
    return {
      ok: res.ok,
      status: res.status,
      source: 'live_adapter',
      message: res.ok ? `Gift card ${action} succeeded.` : `Gift card endpoint returned HTTP ${res.status}.`,
      data: json
    };
  } catch (err) {
    return {
      ok: false,
      source: 'network_error',
      status: err.status || 502,
      message: err.message
    };
  }
}

export async function runLogoutAdapter(account, userId = 'admin_bypass') {
  const cfg = store.state.settings.webAdapters || {};
  if (cfg.logoutUrl) {
    let extraHeaders = {};
    try {
      extraHeaders = JSON.parse(cfg.logoutHeadersJson || '{}');
    } catch {
      extraHeaders = {};
    }
    try {
      await proxiedFetch(
        cfg.logoutUrl,
        {
          method: cfg.logoutMethod || 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: account.sessionToken ? `Bearer ${account.sessionToken}` : '',
            ...extraHeaders
          },
          body: JSON.stringify({ phone: account.phone, sessionToken: account.sessionToken })
        },
        { userId, endpoint: 'adapter:logout' }
      );
    } catch {
      // still clear local session
    }
  }
  account.sessionToken = '';
  account.status = 'logged_out';
  account.otpPending = false;
  account.runtimeOpen = false;
  account.lastError = '';
  store.save();
  return { ok: true, cleared: true, remoteCalled: Boolean(cfg.logoutUrl) };
}

export { MCP_TOOLS_SPEC };
