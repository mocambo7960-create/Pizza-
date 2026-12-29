import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { store, UPLOAD_DIR } from './store.js';
import { proxiedFetch, maskProxyUrl, isAllowedImageUrl } from './proxy.js';
import { searchIndiaPlaces, reverseGeocodeIndia, toValidCoord, hasValidCoords } from './geocoder.js';
import {
  MCP_TOOLS_SPEC,
  normalizeLiveMcpMenu,
  extractList,
  extractCategoryList,
  parseMoneyNum,
  extractDisplayText,
  normalizeDominosImageUrl
} from './catalog.js';

export const CATALOG_IMG_DIR = path.join(UPLOAD_DIR, 'catalog');
fs.mkdirSync(CATALOG_IMG_DIR, { recursive: true });

// Per-account MCP transport sessions (prevents cross-user/cross-account Mcp-Session-Id clobbering!)
const mcpTransports = new Map();
let lastProbeResult = null;
let autoSyncTimer = null;
let lastAutoSyncAt = null;
let lastAutoSyncSummary = null;

function getTransportState(key = 'shared') {
  const k = String(key || 'shared');
  if (!mcpTransports.has(k)) {
    mcpTransports.set(k, { sessionHeader: null, initialized: false, inFlightInit: null, lastUsedAt: 0 });
  }
  return mcpTransports.get(k);
}

function mimeToExt(ct = '') {
  const low = String(ct || '').toLowerCase();
  if (low.includes('png')) return 'png';
  if (low.includes('webp')) return 'webp';
  if (low.includes('gif')) return 'gif';
  return 'jpg';
}

export function detectImageExt(buf, contentType = '') {
  if (!Buffer.isBuffer(buf) || buf.byteLength < 100 || buf.byteLength > 5 * 1024 * 1024) return null;
  // Magic byte verification (works even if CDN sends application/octet-stream)
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'gif';
  if (
    buf.byteLength >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  const ct = String(contentType || '').toLowerCase();
  if (ct.startsWith('image/')) return mimeToExt(ct);
  return null;
}

function writeFileAtomicSync(targetPath, buffer) {
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, buffer);
  fs.renameSync(tmp, targetPath);
}

export function makeSafeSkuFileBase(skuId) {
  const raw = String(skuId || '').trim();
  const clean = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (clean.length <= 56 && clean === raw) return clean;
  const hash = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 8);
  return `${clean.slice(0, 47)}_${hash}`;
}

export function findCachedImageFile(fileBase) {
  for (const ext of ['jpg', 'png', 'webp', 'gif']) {
    const fp = path.join(CATALOG_IMG_DIR, `${fileBase}.${ext}`);
    try {
      const st = fs.statSync(fp);
      if (st.isFile() && st.size >= 100) return path.basename(fp);
    } catch {
      // missing
    }
  }
  return null;
}

export function closeMcpTransportSession(transportKey = null) {
  if (transportKey === null || transportKey === undefined) {
    let closed = false;
    for (const st of mcpTransports.values()) {
      if (st.sessionHeader || st.initialized) closed = true;
    }
    mcpTransports.clear();
    return { closed, at: new Date().toISOString() };
  }
  const k = String(transportKey || 'shared');
  const st = mcpTransports.get(k);
  const hadSession = Boolean(st?.sessionHeader || st?.initialized);
  mcpTransports.delete(k);
  return { closed: hadSession, at: new Date().toISOString() };
}

export function getAutoSyncStatus() {
  let hasActiveMcpSession = false;
  for (const st of mcpTransports.values()) {
    if (st.sessionHeader) { hasActiveMcpSession = true; break; }
  }
  return {
    enabled: Boolean(store.state.settings.menuAutoSync !== false),
    intervalSeconds: Number(store.state.settings.menuTtlSeconds || 180),
    lastAutoSyncAt,
    lastAutoSyncSummary,
    hasActiveMcpSession,
    activeTransports: mcpTransports.size
  };
}

export function startMenuAutoSyncScheduler() {
  if (autoSyncTimer) clearInterval(autoSyncTimer);
  const intervalMs = Math.max(60_000, Number(store.state.settings.menuTtlSeconds || 180) * 1000);
  autoSyncTimer = setInterval(async () => {
    if (store.state.settings.menuAutoSync === false) return;
    // Deduplicate menuCache entries (aliases like storeId + geoKey point to the same store)
    const uniqueEntries = new Map();
    for (const [k, menu] of Object.entries(store.state.menuCache || {})) {
      if (!k || k === 'NONE' || !menu?.store) continue;
      const realId = String(menu.store.storeId || menu.store.cacheKey || k).trim();
      if (!realId || uniqueEntries.has(realId)) continue;
      if (menu.store.storeId || hasValidCoords(menu.store.lat, menu.store.lng)) {
        uniqueEntries.set(realId, menu);
      }
    }
    const targets = [...uniqueEntries.values()].slice(0, 5);
    if (!targets.length) return;
    let refreshed = 0;
    let priceChanges = 0;
    for (const prev of targets) {
      try {
        const prevPrices = new Map((prev?.items || []).map((i) => [i.skuId, i.basePrice]));
        const next = await syncLiveMenuForStore({ ...prev.store }, { forceRefresh: true, userId: 'system_autosync' });
        if (!next.staleFallback) refreshed += 1;
        for (const it of next.items || []) {
          if (prevPrices.has(it.skuId) && prevPrices.get(it.skuId) !== it.basePrice) priceChanges += 1;
        }
      } catch {
        // Record honestly; never fabricate data
      }
    }
    lastAutoSyncAt = new Date().toISOString();
    lastAutoSyncSummary = `Attempted refresh for ${refreshed}/${targets.length} live store(s); ${priceChanges} price delta(s) detected.`;
  }, intervalMs);
  autoSyncTimer.unref?.();
}

const inFlightImageDownloads = new Map();

export async function cacheImageFromUrl(rawUrl, fileBase, userId = 'system') {
  const normalized = normalizeDominosImageUrl(rawUrl);
  if (!normalized || normalized.startsWith('/catalog-images/') || normalized.startsWith('/images/')) return normalized || null;
  if (!isAllowedImageUrl(normalized)) return null;

  const existing = findCachedImageFile(fileBase);
  if (existing) return `/catalog-images/${existing}`;

  if (inFlightImageDownloads.has(fileBase)) {
    return await inFlightImageDownloads.get(fileBase);
  }

  const job = (async () => {
    try {
      const resp = await proxiedFetch(
        normalized,
        {
          method: 'GET',
          headers: {
            Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
            Referer: 'https://pizzaonline.dominos.co.in/',
            'User-Agent': 's-dominos-ordering/1.3'
          }
        },
        {
          userId,
          endpoint: `image-cache:${fileBase.slice(0, 32)}`,
          timeoutMs: 10_000,
          skipUserLimit: true,
          skipQuota: true,
          directFirst: true
        }
      );
      if (!resp.ok) return null;
      const ext = detectImageExt(resp.buffer, resp.headers.get('content-type') || '');
      if (!ext) return null;
      const filename = `${fileBase}.${ext}`;
      writeFileAtomicSync(path.join(CATALOG_IMG_DIR, filename), resp.buffer);
      return `/catalog-images/${filename}`;
    } catch {
      return null;
    } finally {
      inFlightImageDownloads.delete(fileBase);
    }
  })();

  inFlightImageDownloads.set(fileBase, job);
  return await job;
}

export async function captureAndCacheMenuImages(menu, userId = 'system', { background = false } = {}) {
  if (!menu?.items?.length) return menu;
  const overrides = store.state.settings.imageOverrides || {};
  let existingCount = 0;
  let capturedCount = 0;
  const queue = [];

  for (const item of menu.items) {
    const safeSku = makeSafeSkuFileBase(item.skuId);
    const legacySku = String(item.skuId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
    if (overrides[item.skuId] || overrides[legacySku]) {
      item.image = overrides[item.skuId] || overrides[legacySku];
      item.imageCaptured = true;
      existingCount += 1;
      continue;
    }
    const existing = findCachedImageFile(safeSku) || (legacySku !== safeSku ? findCachedImageFile(legacySku) : null);
    if (existing) {
      item.image = `/catalog-images/${existing}`;
      item.imageCaptured = true;
      existingCount += 1;
    } else {
      const rawUrl = normalizeDominosImageUrl(item.rawImageUrl || item.image);
      if (rawUrl && !rawUrl.startsWith('/catalog-images/') && !rawUrl.startsWith('/images/') && !rawUrl.startsWith('/api/') && isAllowedImageUrl(rawUrl) && queue.length < 350) {
        queue.push({ target: item, rawUrl, fileBase: safeSku });
      }
    }
    // Also queue combo option images
    for (const grp of item.comboGroups || []) {
      for (const opt of grp.options || []) {
        const optBase = makeSafeSkuFileBase(`opt_${opt.skuId}`);
        const optExisting = findCachedImageFile(optBase);
        if (optExisting) {
          opt.image = `/catalog-images/${optExisting}`;
        } else {
          const optUrl = normalizeDominosImageUrl(opt.rawImageUrl || opt.image);
          if (optUrl && !optUrl.startsWith('/catalog-images/') && !optUrl.startsWith('/images/') && !optUrl.startsWith('/api/') && isAllowedImageUrl(optUrl) && queue.length < 350) {
            queue.push({ target: opt, rawUrl: optUrl, fileBase: optBase });
          }
        }
      }
    }
  }

  const runDownloads = async () => {
    let cursor = 0;
    const workers = Array.from({ length: Math.min(8, queue.length) }, async () => {
      while (cursor < queue.length) {
        const task = queue[cursor++];
        if (!task) break;
        const localUrl = await cacheImageFromUrl(task.rawUrl, task.fileBase, userId);
        if (localUrl) {
          task.target.image = localUrl;
          task.target.imageCaptured = true;
          capturedCount += 1;
        }
      }
    });
    await Promise.all(workers);
    menu.capturedImagesCount = existingCount + capturedCount;
    if (capturedCount > 0) store.saveSoon();
  };

  menu.capturedImagesCount = existingCount;
  if (queue.length) {
    if (background) {
      runDownloads().catch(() => {});
    } else {
      await runDownloads();
    }
  }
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
  const transportKey = meta.transportKey || 'shared';
  const tState = getTransportState(transportKey);
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'User-Agent': 's-dominos-ordering/1.3'
  };
  if (tState.initialized && method !== 'initialize') {
    headers['MCP-Protocol-Version'] = '2025-03-26';
  }
  if (tState.sessionHeader) headers['Mcp-Session-Id'] = tState.sessionHeader;

  const payload = isNotification
    ? { jsonrpc: '2.0', method, params }
    : { jsonrpc: '2.0', id: `${Date.now()}-${Math.floor(Math.random() * 10000)}`, method, params };

  const res = await proxiedFetch(endpoint, { method: 'POST', headers, body: JSON.stringify(payload) }, {
    userId: meta.userId || 'system',
    endpoint: `mcp:${method}${params?.name ? '/' + params.name : ''}`,
    timeoutMs: meta.timeoutMs || 18_000,
    skipUserLimit: Boolean(meta.skipUserLimit),
    highLoadBoost: Boolean(meta.highLoadBoost)
  });

  const newSession = res.headers.get('mcp-session-id');
  if (newSession) {
    tState.sessionHeader = newSession;
    tState.lastUsedAt = Date.now();
  }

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
  if (res.status === 404 && tState.sessionHeader && method !== 'initialize') {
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
    err.code = isMcpTransportSessionError(msg)
      ? 'MCP_SESSION_STALE'
      : isSessionAuthError(msg)
      ? 'SESSION_EXPIRED'
      : 'MCP_RPC_ERROR';
    err.rpcError = parsed.error;
    throw err;
  }
  return { result: parsed?.result ?? parsed, latencyMs: res.latencyMs, viaProxy: res.viaProxy };
}

export async function ensureMcpInitialized(meta = {}) {
  const transportKey = meta.transportKey || 'shared';
  const tState = getTransportState(transportKey);
  if (tState.initialized && tState.sessionHeader) {
    tState.lastUsedAt = Date.now();
    return;
  }
  if (tState.inFlightInit) return await tState.inFlightInit;
  tState.inFlightInit = (async () => {
    const initRes = await mcpJsonRpc(
      'initialize',
      {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 's-dominos-ordering', version: '1.3.0' }
      },
      { ...meta, transportKey }
    );
    // Complete Streamable HTTP MCP handshake notification (best-effort)
    try {
      await mcpJsonRpc('notifications/initialized', {}, { ...meta, transportKey }, true);
    } catch {
      // Some servers accept calls immediately after initialize
    }
    tState.initialized = true;
    tState.lastUsedAt = Date.now();
    return initRes;
  })();
  try {
    return await tState.inFlightInit;
  } finally {
    tState.inFlightInit = null;
  }
}

let liveToolsList = [];
let liveToolsMap = new Map();
let lastToolsListError = '';
const mcpDebugLog = [];

export function getToolDebugInfo(toolName) {
  const t = liveToolsMap.get(toolName);
  return {
    liveSchemaLoaded: liveToolsList.length > 0,
    toolsCount: liveToolsList.length,
    lastToolsListError: lastToolsListError || null,
    toolFound: Boolean(t),
    description: t?.description || null,
    inputSchema: t?.inputSchema || null
  };
}

function maskSensitive(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.slice(0, 12).map(maskSensitive);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (/token|authorization|pin|otp|secret/i.test(k) && typeof v === 'string' && v.length > 4) {
      out[k] = `***${v.slice(-4)}`;
    } else if (typeof v === 'object' && v !== null) {
      out[k] = maskSensitive(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function recordMcpDebug(entry) {
  mcpDebugLog.unshift({
    at: new Date().toISOString(),
    ...entry
  });
  if (mcpDebugLog.length > 20) mcpDebugLog.length = 20;
}

export function getMcpDebugLog() {
  return mcpDebugLog;
}

export function buildSampleArgsFromSchema(schema, depth = 0) {
  if (!schema?.properties || typeof schema.properties !== 'object' || depth > 2) return {};
  const out = {};
  for (const [key, prop] of Object.entries(schema.properties)) {
    if (key === 'sessionToken') continue;
    if (prop?.default !== undefined) { out[key] = prop.default; continue; }
    if (Array.isArray(prop?.enum) && prop.enum.length) { out[key] = prop.enum[0]; continue; }
    if (prop?.type === 'object' && prop?.properties) out[key] = buildSampleArgsFromSchema(prop, depth + 1);
    else if (prop?.type === 'number' || prop?.type === 'integer') out[key] = 0;
    else if (prop?.type === 'boolean') out[key] = false;
    else if (prop?.type === 'array') out[key] = [];
    else out[key] = '';
  }
  return out;
}

export function getLiveToolsSpec() {
  if (liveToolsList.length) {
    return liveToolsList.map((t) => {
      const staticMatch = MCP_TOOLS_SPEC.find((s) => s.name === t.name);
      const topProps = t.inputSchema?.properties || {};
      const nestedReqProps = topProps.request?.properties || {};
      return {
        name: t.name,
        category: staticMatch?.category || 'Live MCP',
        safety: t.annotations?.destructiveHint
          ? 'destructive'
          : t.annotations?.readOnlyHint
          ? 'read-only'
          : staticMatch?.safety || 'mutating',
        requiresSession: Boolean(topProps.sessionToken || nestedReqProps.sessionToken || staticMatch?.requiresSession),
        description: t.description || staticMatch?.description || '',
        inputSchema: t.inputSchema || null,
        sampleArgs: staticMatch?.sampleArgs || buildSampleArgsFromSchema(t.inputSchema),
        fromLiveServer: true
      };
    });
  }
  return MCP_TOOLS_SPEC.map((s) => ({ ...s, inputSchema: null, fromLiveServer: false }));
}

export function hasLiveToolsSchema() {
  return liveToolsList.length > 0;
}

async function fetchAndCacheLiveTools(meta = {}) {
  try {
    const toolsResp = await mcpJsonRpc('tools/list', {}, meta);
    const liveTools = Array.isArray(toolsResp.result?.tools)
      ? toolsResp.result.tools
      : Array.isArray(toolsResp.tools)
      ? toolsResp.tools
      : [];
    if (liveTools.length) {
      liveToolsList = liveTools;
      liveToolsMap = new Map(liveTools.map((t) => [t.name, t]));
      lastToolsListError = '';
    } else {
      lastToolsListError = `tools/list returned 0 tools (keys: ${Object.keys(toolsResp.result || toolsResp || {}).join(', ')})`;
    }
    return { liveTools, latencyMs: toolsResp.latencyMs, viaProxy: toolsResp.viaProxy };
  } catch (err) {
    lastToolsListError = err.message || 'tools/list failed';
    return { liveTools: [], latencyMs: 0, viaProxy: false, error: lastToolsListError };
  }
}

const ALIAS_GROUPS = [
  ['mobile', 'mobileNumber', 'phone', 'phoneNumber', 'mobile_number', 'contactNumber'],
  ['otp', 'code', 'otpCode', 'verificationCode'],
  ['latitude', 'lat'],
  ['longitude', 'lng', 'lon', 'long'],
  ['sessionToken', 'session_token', 'token', 'authToken'],
  ['searchQuery', 'query', 'search', 'address', 'landmark', 'location'],
  ['placeId', 'place_id'],
  ['address_id', 'addressId'],
  ['cartId', 'cart_id', 'cartID', 'activeCartId', 'shoppingCartId'],
  ['orderId', 'order_id', 'orderNumber', 'order_number', 'orderNo'],
  ['pincode', 'pinCode', 'postalCode', 'zipCode'],
  ['customerMobile', 'receiverMobile', 'customerPhone', 'contactMobile'],
  ['customerName', 'receiverName'],
  ['curatedCategoryId', 'categoryId', 'category_id', 'categoryCode', 'category']
];

function coerceValueForSpec(val, spec) {
  let outVal = val;
  if (Array.isArray(spec?.enum) && typeof outVal === 'string') {
    const matchEnum = spec.enum.find((e) => String(e).toLowerCase() === outVal.toLowerCase());
    if (matchEnum !== undefined) outVal = matchEnum;
  }
  if ((spec?.type === 'number' || spec?.type === 'integer') && typeof outVal === 'string' && outVal.trim() !== '' && !Number.isNaN(Number(outVal))) {
    outVal = Number(outVal);
  } else if (spec?.type === 'string' && typeof outVal === 'number') {
    outVal = String(outVal);
  }
  return outVal;
}

function mapFlatArgsToObjectSchema(schema, sourceArgs = {}, allowExtras = false) {
  const props = schema?.properties;
  if (!props || typeof props !== 'object') return { ...sourceArgs };
  const propKeys = Object.keys(props);
  const findKey = (candidates) => candidates.find((c) => propKeys.includes(c));
  const out = {};

  // Unwrap already-nested wrapper object if present at top level (e.g. caller passed { request: { action, mobile } })
  const flatSource = { ...sourceArgs };
  for (const wrapperKey of ['request', 'input', 'payload', 'req', 'body']) {
    if (sourceArgs[wrapperKey] && typeof sourceArgs[wrapperKey] === 'object' && !Array.isArray(sourceArgs[wrapperKey])) {
      // Only merge if wrapperKey is not itself a nested object property in target schema
      if (!(props[wrapperKey]?.type === 'object' && props[wrapperKey]?.properties)) {
        Object.assign(flatSource, sourceArgs[wrapperKey]);
        delete flatSource[wrapperKey];
      }
    }
  }

  // Exact key matches first
  for (const [k, v] of Object.entries(flatSource)) {
    if (v === undefined) continue;
    if (propKeys.includes(k)) {
      const spec = props[k];
      if (spec?.type === 'object' && spec?.properties && typeof v === 'object' && v !== null && !Array.isArray(v)) {
        out[k] = mapFlatArgsToObjectSchema(spec, v, spec.additionalProperties !== false);
      } else {
        out[k] = coerceValueForSpec(v, spec);
      }
    }
  }

  // Alias mapping (only when the caller did NOT pass an already-exact schema property!)
  for (const group of ALIAS_GROUPS) {
    const providedKey = group.find((k) => flatSource[k] !== undefined && !propKeys.includes(k));
    if (!providedKey) continue;
    const schemaKey = findKey(group);
    if (schemaKey && out[schemaKey] === undefined) {
      out[schemaKey] = coerceValueForSpec(flatSource[providedKey], props[schemaKey]);
    }
  }

  // Handle Spring AI / DTO wrapper objects like Domino's { request: { action, mobile, otp } }
  const wrapperCandidates = ['request', 'input', 'payload', 'req', 'body'];
  for (const wKey of wrapperCandidates) {
    const wSpec = props[wKey];
    if (!wSpec || wSpec.type !== 'object' || !wSpec.properties) continue;
    const existingObj =
      flatSource[wKey] && typeof flatSource[wKey] === 'object' && !Array.isArray(flatSource[wKey])
        ? flatSource[wKey]
        : {};
    // Collect any top-level fields that belong inside the wrapper (without duplicating ones already mapped at top level)
    const innerCandidate = { ...existingObj };
    for (const [k, v] of Object.entries(flatSource)) {
      if (v === undefined || k === wKey) continue;
      if (propKeys.includes(k) && k !== wKey) continue;
      if (ALIAS_GROUPS.some((g) => g.includes(k) && findKey(g) && findKey(g) !== wKey)) continue;
      if (innerCandidate[k] === undefined) innerCandidate[k] = v;
    }
    if (Object.keys(innerCandidate).length || (Array.isArray(schema.required) && schema.required.includes(wKey))) {
      out[wKey] = mapFlatArgsToObjectSchema(wSpec, innerCandidate, wSpec.additionalProperties !== false);
    }
  }

  // Keep unmapped extras only when permitted AND not consumed by a wrapper object
  if (allowExtras && schema.additionalProperties !== false) {
    const consumedByWrapper = new Set();
    for (const wKey of wrapperCandidates) {
      if (out[wKey] && typeof out[wKey] === 'object') {
        for (const innerKey of Object.keys(out[wKey])) consumedByWrapper.add(innerKey);
        const wProps = props[wKey]?.properties ? Object.keys(props[wKey].properties) : [];
        for (const g of ALIAS_GROUPS) {
          if (g.some((k) => wProps.includes(k))) g.forEach((k) => consumedByWrapper.add(k));
        }
      }
    }
    for (const [k, v] of Object.entries(flatSource)) {
      if (v === undefined || out[k] !== undefined || consumedByWrapper.has(k)) continue;
      if (ALIAS_GROUPS.some((g) => g.includes(k) && findKey(g))) continue;
      out[k] = v;
    }
  }
  return out;
}

export function adaptArgsToSchema(toolName, rawArgs = {}, explicitSchema = null) {
  const schema = explicitSchema || liveToolsMap.get(toolName)?.inputSchema;
  if (!schema?.properties || typeof schema.properties !== 'object') return { ...rawArgs };
  return mapFlatArgsToObjectSchema(schema, rawArgs, schema.additionalProperties !== false);
}

export function deepFindValue(obj, candidateKeys = [], maxDepth = 5) {
  if (!obj || maxDepth < 0) return undefined;
  if (typeof obj === 'string') {
    const trimmed = obj.trim();
    if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && trimmed.length <= 500_000) {
      try {
        return deepFindValue(JSON.parse(trimmed), candidateKeys, maxDepth - 1);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
  if (typeof obj !== 'object') return undefined;
  if (Array.isArray(obj)) {
    for (const entry of obj.slice(0, 4)) {
      if (entry && (typeof entry === 'object' || typeof entry === 'string')) {
        const found = deepFindValue(entry, candidateKeys, maxDepth - 1);
        if (found !== undefined) return found;
      }
    }
    return undefined;
  }
  for (const k of candidateKeys) {
    if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
  }
  for (const val of Object.values(obj)) {
    if (val && (typeof val === 'object' || (typeof val === 'string' && (val.trim().startsWith('{') || val.trim().startsWith('['))))) {
      const found = deepFindValue(val, candidateKeys, maxDepth - 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

const STORE_ID_KEYS = [
  'storeId', 'storeID', 'StoreId', 'storeCode', 'StoreCode', 'store_id', 'store_code',
  'dpiStoreId', 'dpi_store_id', 'dpiCode',
  'servicingStoreId', 'servicingStoreCode', 'servingStoreId', 'servingStoreCode',
  'deliveryStoreId', 'deliveryStoreCode', 'selectedStoreId', 'nearestStoreId',
  'fulfillmentStoreId', 'fulfilmentStoreId', 'posStoreId', 'shopId',
  'outletId', 'outletCode', 'branchId', 'branchCode', 'storeNo', 'storeNumber',
  'store_no', 'store_number', 'restaurantId', 'locationId'
];

function cleanStoreIdValue(val) {
  if (val === null || val === undefined || typeof val === 'object') return '';
  const s = String(val).trim();
  if (!s || /^(null|undefined|none|0|-1|n\/a|na|unknown)$/i.test(s)) return '';
  return s;
}

function extractReadableText(payload) {
  if (!payload) return '';
  if (typeof payload === 'string') return payload;
  for (const k of ['message', 'error', 'detail', 'reason', 'text', 'msg', 'description']) {
    if (typeof payload[k] === 'string' && payload[k].trim()) return payload[k].trim();
  }
  if (payload.data && typeof payload.data === 'object') return extractReadableText(payload.data);
  return '';
}

export function assessOtpResponse(data, action = 'SEND') {
  const text = extractReadableText(data) || (typeof data === 'string' ? data : JSON.stringify(data || {}));
  const sessionToken = deepFindValue(data, ['sessionToken', 'session_token', 'authToken', 'accessToken']);
  const explicitFail =
    data?.ok === false ||
    data?.success === false ||
    ['error', 'fail', 'failed', 'failure', 'invalid', 'rejected'].includes(String(data?.status || '').toLowerCase()) ||
    Boolean(data?.error && typeof data.error === 'string') ||
    (data?.error && data.error !== false && typeof data.error === 'object');

  const textLooksFail = /\b(fail(ed)?|invalid|error|exceeded|rate.?limit|blocked|unauthoriz|missing|required|not sent|unable|try again|expired|incorrect|wrong|denied|not valid|not registered)\b/i.test(text);

  if (action === 'VERIFY') {
    if (sessionToken && typeof sessionToken === 'string' && sessionToken.length >= 6) {
      return { ok: true, sessionToken, message: text || 'OTP verified successfully.' };
    }
    return {
      ok: false,
      sessionToken: null,
      message: text || "Domino's did not return a sessionToken. Double-check the 6-digit SMS code and raw response."
    };
  }

  // SEND
  const explicitSuccess =
    data?.ok === true ||
    data?.success === true ||
    ['ok', 'success', 'sent', 'otp_sent'].includes(String(data?.status || '').toLowerCase()) ||
    /\b(otp\s*(has been\s*)?sent|sent\s*(successfully|to)|code\s*sent|dispatched)\b/i.test(text);

  if (explicitFail || (textLooksFail && !explicitSuccess)) {
    return { ok: false, message: text || 'Domino\'s rejected the OTP send request.' };
  }
  return {
    ok: true,
    verifiedSent: explicitSuccess,
    message: text || 'Request accepted by Domino\'s MCP (check raw response below if SMS does not arrive).'
  };
}

function hasMenuActionsPayload(raw) {
  const lists = [raw?.actions, raw?.data?.actions, raw?.response?.actions];
  for (const arr of lists) {
    if (!Array.isArray(arr) || !arr.length) continue;
    const hit = arr.some((a) =>
      /\b(menu|bestseller|reorder|combos?)\b/i.test(`${a?.label || ''} ${a?.message || ''} ${a?.title || ''} ${a?.text || ''}`)
    );
    if (hit) return true;
  }
  return false;
}

export function extractStoreFromPayload(payload, geo = null, session = null) {
  const raw = payload || {};
  const text = extractReadableText(raw);

  // First check if Domino's returned an auth/error/parameter message (never confuse cart/coupon expiry with OTP session expiry!)
  const explicitErr =
    raw?.ok === false ||
    raw?.success === false ||
    Boolean(raw?.error) ||
    ['error', 'fail', 'failed', 'unauthorized'].includes(String(raw?.status || '').toLowerCase());

  if (isSessionAuthError(raw)) {
    return { kind: 'session_required', message: text || "Domino's MCP requires an OTP-verified session token to look up stores." };
  }
  const foundRawStoreId = cleanStoreIdValue(deepFindValue(raw, STORE_ID_KEYS, 7));
  if (explicitErr && !foundRawStoreId) {
    return { kind: 'error', message: text || 'Domino\'s store lookup returned an error.' };
  }

  // Extract store object strictly from THIS location's live response (handles object OR array responses!)
  const storeObj =
    raw.store ||
    raw.selectedStore ||
    raw.storeDetails ||
    raw.nearestStore ||
    raw.deliveryStore ||
    raw.servicingStore ||
    (Array.isArray(raw.stores) && raw.stores[0]) ||
    (Array.isArray(raw.storeList) && raw.storeList[0]) ||
    (Array.isArray(raw.outlets) && raw.outlets[0]) ||
    raw.response?.store ||
    raw.response?.selectedStore ||
    (Array.isArray(raw.response?.stores) && raw.response.stores[0]) ||
    raw.data?.store ||
    raw.data?.selectedStore ||
    (Array.isArray(raw.data?.stores) && raw.data.stores[0]) ||
    raw.response ||
    raw.data ||
    raw;

  let storeId = cleanStoreIdValue(deepFindValue(storeObj, STORE_ID_KEYS, 7)) || foundRawStoreId;
  if (!storeId && storeObj?.id && (storeObj?.storeName || storeObj?.address || storeObj?.city || storeObj?.etaMinutes || storeObj?.isOpen !== undefined)) {
    storeId = cleanStoreIdValue(storeObj.id);
  }
  if (!storeId && typeof text === 'string' && text) {
    // Handles "store code is 65123", "Store #DPI65123", "outlet id: 65123"
    const m = text.match(/\b(?:store|outlet|branch)(?:\s*(?:id|code|no\.?|number))?\s*(?:is|=|:|#|-)?\s*([A-Z]{0,4}\d{4,7}|[A-Z0-9]{5,10})\b/i);
    if (m && !/^(is|at|for|not|the|with|from|none|found|open|closed|ready|here|near)$/i.test(m[1])) {
      storeId = cleanStoreIdValue(m[1]);
    }
  }

  const predCandidate = deepFindValue(raw, ['predictions', 'suggestions', 'places', 'candidates'], 4);
  const predictions = Array.isArray(predCandidate) ? predCandidate : [];
  const firstPlaceId = String(
    predictions.find((p) => p && (p.placeId || p.place_id))?.placeId ||
      predictions.find((p) => p && (p.placeId || p.place_id))?.place_id ||
      ''
  ).trim();

  const deliverableFlag = deepFindValue(storeObj, [
    'deliverable',
    'isServiceable',
    'serviceable',
    'isDeliverable',
    'deliveryAvailable',
    'isDeliveryAvailable',
    'canDeliver'
  ]);
  const explicitUndeliverable =
    deliverableFlag === false ||
    /\b(not\s*serviceable|unserviceable|doesn'?t\s*deliver|does\s*not\s*deliver|outside\s*(?:our\s*)?delivery|no\s*(?:nearby\s*)?store\s*found|cannot\s*deliver|delivery\s*(?:is\s*)?not\s*available)\b/i.test(text);
  const actionsReady = hasMenuActionsPayload(raw);

  // Domino's India MCP returns { actions: [Bestsellers, Menu, Reorder] } once delivery store is resolved server-side!
  const deliverable = explicitUndeliverable
    ? false
    : Boolean(storeId) || deliverableFlag === true || actionsReady;

  const cleanStoreId = storeId ? String(storeId) : '';
  const geoLat = toValidCoord(geo?.lat, -90, 90);
  const geoLng = toValidCoord(geo?.lng, -180, 180);
  const storeLat = toValidCoord(deepFindValue(storeObj, ['latitude', 'lat']), -90, 90);
  const storeLng = toValidCoord(deepFindValue(storeObj, ['longitude', 'lng', 'lon']), -180, 180);
  const finalLat = hasValidCoords(geoLat, geoLng) ? geoLat : hasValidCoords(storeLat, storeLng) ? storeLat : null;
  const finalLng = hasValidCoords(geoLat, geoLng) ? geoLng : hasValidCoords(storeLat, storeLng) ? storeLng : null;
  const geoKey = hasValidCoords(finalLat, finalLng) ? `geo_${finalLat.toFixed(3)}_${finalLng.toFixed(3)}` : '';
  const cacheKey =
    cleanStoreId ||
    geoKey ||
    (geo?.pincode ? `pin_${String(geo.pincode).replace(/\D/g, '').slice(0, 6)}` : 'live_store');
  const rawNameVal = deepFindValue(storeObj, ['storeName', 'storeDisplayName', 'outletName', 'outletDisplayName', 'branchName', 'shortName', 'name']);
  const resolvedName = extractDisplayText(rawNameVal) ||
      (deliverable
        ? cleanStoreId
          ? `Domino's Store ${cleanStoreId}`
          : `Domino's Delivery${geo?.city || geo?.name ? ` (${geo.city || geo.name})` : ''}`
        : 'No nearby store');

  return {
    kind: 'store',
    firstPlaceId: firstPlaceId || null,
    store: {
      storeId: cleanStoreId,
      cacheKey,
      name: resolvedName,
      city: extractDisplayText(deepFindValue(storeObj, ['city', 'storeCity'])) || geo?.city || '',
      pincode: String(deepFindValue(storeObj, ['pincode', 'postalCode', 'zip']) || geo?.pincode || '').replace(/\D/g, '').slice(0, 6),
      address: extractDisplayText(deepFindValue(storeObj, ['address', 'storeAddress', 'formattedAddress', 'addressLine1', 'locality'])) || geo?.displayName || '',
      lat: finalLat,
      lng: finalLng,
      isOpen: deepFindValue(storeObj, ['isOpen', 'open']) !== false,
      deliverable,
      actionsReady,
      etaMinutes: parseMoneyNum(deepFindValue(storeObj, ['etaMinutes', 'deliveryEta', 'eta'])) || null,
      predictions,
      source: 'live_mcp',
      rawMessage: text || '',
      raw
    }
  };
}

export async function probeConnection(userId = 'admin_bypass') {
  const started = Date.now();
  try {
    closeMcpTransportSession('probe');
    await ensureMcpInitialized({ userId, transportKey: 'probe' });
    const toolsResp = await mcpJsonRpc('tools/list', {}, { userId, transportKey: 'probe' });
    const liveTools = Array.isArray(toolsResp.result?.tools) ? toolsResp.result.tools : [];
    if (liveTools.length) {
      liveToolsList = liveTools;
      liveToolsMap = new Map(liveTools.map((t) => [t.name, t]));
    }
    lastProbeResult = {
      ok: true,
      mode: 'live_mcp',
      status: 200,
      latencyMs: Date.now() - started,
      viaProxy: toolsResp.viaProxy,
      proxy: maskProxyUrl(store.state.settings.proxyUrl),
      toolCount: liveTools.length,
      tools: liveTools.map((t) => t.name),
      liveSchemaLoaded: liveTools.length > 0,
      checkedAt: new Date().toISOString(),
      message: `Connected live to Domino's India MCP (${liveTools.length} tools & schemas loaded).`
    };
    recordMcpDebug({ tool: 'tools/list', ok: true, latencyMs: lastProbeResult.latencyMs, args: {}, responsePreview: `${liveTools.length} live tools loaded: ${liveTools.map((t) => t.name).join(', ')}` });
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
      toolCount: liveToolsList.length || MCP_TOOLS_SPEC.length,
      liveSchemaLoaded: liveToolsList.length > 0,
      checkedAt: new Date().toISOString(),
      message: err.message
    };
    recordMcpDebug({ tool: 'probe', ok: false, latencyMs: lastProbeResult.latencyMs, args: {}, responsePreview: err.message });
  }
  return lastProbeResult;
}

export function getLastProbeResult() {
  return lastProbeResult;
}

function maybeParseJsonString(val) {
  if (typeof val !== 'string') return val;
  const t = val.trim();
  if ((t.startsWith('{') || t.startsWith('[')) && t.length <= 2_000_000) {
    try { return JSON.parse(t); } catch { return val; }
  }
  return val;
}

function unwrapToolPayload(result) {
  if (!result) return null;
  let base = null;
  if (result.structuredContent) {
    base = result.structuredContent;
  } else if (Array.isArray(result.content)) {
    const textParts = result.content.filter((c) => c.type === 'text' && c.text).map((c) => c.text);
    for (const part of textParts) {
      const parsed = maybeParseJsonString(part);
      if (parsed !== part) {
        base = parsed;
        break;
      }
    }
    if (base === null && textParts.length) return { text: textParts.join('\n') };
  }
  if (base === null) base = result;
  if (base && typeof base === 'object' && !Array.isArray(base)) {
    let cloned = null;
    for (const k of ['data', 'result', 'response', 'body', 'payload']) {
      if (typeof base[k] === 'string') {
        const parsed = maybeParseJsonString(base[k]);
        if (parsed !== base[k]) {
          if (!cloned) cloned = { ...base };
          cloned[k] = parsed;
        }
      }
    }
    if (cloned) return cloned;
  }
  return base;
}

const MCP_TRANSPORT_ERR_RE = /mcp-session-id|unknown\s*session|session\s*not\s*found|no\s*session\s*found|invalid\s*session\s*id|transport\s*session|session\s*does\s*not\s*exist/i;
const CART_NOT_FOUND_ERR_RE = /cart(?:\s*id)?\s*(?:is\s*|has\s*)?(?:not\s*found|does\s*not\s*exist|doesn'?t\s*exist|invalid|expired|inactive|no\s*longer\s*exists|missing\s*in|deleted|cleared)|(?:invalid|unknown|missing|expired|inactive|deleted|cleared)\s*cart(?:\s*id)?|no\s*(?:active\s*)?cart\s*(?:found|exists?)|cart\s*session\s*(?:has\s*)?expired/i;
const CART_ANY_ERR_RE = /cart(?:\s*id)?\s*(?:is\s*|has\s*)?(?:required|missing|not\s*found|does\s*not\s*exist|doesn'?t\s*exist|invalid|expired|inactive|no\s*longer\s*exists|deleted|cleared)|(?:invalid|unknown|missing|expired|inactive|deleted|cleared|required)\s*cart(?:\s*id)?|no\s*(?:active\s*)?cart\s*(?:found|exists?)|cart\s*session\s*(?:has\s*)?expired/i;
const NON_AUTH_EXPIRY_ERR_RE = /cart\s*(?:id|session)?\s*(?:is\s*|has\s*)?(?:expired|invalid|not\s*found|does\s*not\s*exist)|(?:invalid|expired)\s*cart(?:\s*id|\s*session)?|(?:checkout|payment)\s*session\s*(?:has\s*)?expired|(?:coupon|offer|promo|deal|voucher)\s*(?:code\s*)?(?:is\s*|has\s*)?(?:expired|invalid)/i;
const SESSION_AUTH_ERR_MSG_RE = /otp\s*session\s*required|session\s*(?:expired|required|missing)|token\s*(?:expired|invalid|required)|invalid\s*session\s*token|re-?login|unauthoriz|please\s*login|auth(?:entication)?\s*required|login\s*required/i;
const SESSION_AUTH_ERR_CODE_RE = /^(SESSION_EXPIRED|SESSION_REQUIRED|OTP_REQUIRED|OTP_SESSION_REQUIRED|TOKEN_EXPIRED|AUTH_EXPIRED|AUTH_REQUIRED|UNAUTHORIZED|401)$/i;

export function isMcpTransportSessionError(payload) {
  if (!payload) return false;
  const msg = typeof payload === 'string' ? payload : String(payload.error || payload.message || payload.text || '');
  return MCP_TRANSPORT_ERR_RE.test(msg);
}

export function isCartNotFoundError(payload) {
  if (!payload) return false;
  const msg = typeof payload === 'string' ? payload : String(payload.error || payload.message || payload.text || '');
  return CART_NOT_FOUND_ERR_RE.test(msg);
}

export function isCartInvalidOrMissingError(payload) {
  if (!payload) return false;
  const msg = typeof payload === 'string' ? payload : String(payload.error || payload.message || payload.text || '');
  return CART_ANY_ERR_RE.test(msg);
}

export function isSessionAuthError(payload) {
  if (!payload) return false;
  if (typeof payload === 'string') {
    if (MCP_TRANSPORT_ERR_RE.test(payload) || NON_AUTH_EXPIRY_ERR_RE.test(payload)) return false;
    return SESSION_AUTH_ERR_MSG_RE.test(payload);
  }
  if (typeof payload !== 'object') return false;
  if (payload.ok === true || payload.success === true) return false;
  // Never treat a valid populated menu/cart response as an auth error
  if (
    (Array.isArray(payload.products) && payload.products.length > 0) ||
    (Array.isArray(payload.items) && payload.items.length > 0) ||
    (Array.isArray(payload.categories) && payload.categories.length > 0) ||
    (Array.isArray(payload.curatedCategories) && payload.curatedCategories.length > 0)
  ) {
    return false;
  }
  const msg = String(payload.error || payload.message || payload.text || '');
  const code = String(payload.code || '');
  if (MCP_TRANSPORT_ERR_RE.test(msg) || NON_AUTH_EXPIRY_ERR_RE.test(msg)) return false;
  return SESSION_AUTH_ERR_MSG_RE.test(msg) || SESSION_AUTH_ERR_CODE_RE.test(code);
}

function assertToolNotError(result, toolName) {
  if (!result || result.isError !== true) return;
  const payload = unwrapToolPayload(result);
  const rawMsg =
    (typeof payload === 'object' && (payload?.error || payload?.message || payload?.text)) ||
    (typeof payload === 'string' ? payload : `Domino's tool "${toolName}" returned an error.`);
  const msg = String(rawMsg).slice(0, 500);
  const err = new Error(msg);
  err.code = isMcpTransportSessionError(msg)
    ? 'MCP_SESSION_STALE'
    : isSessionAuthError(payload) || isSessionAuthError(msg)
    ? 'SESSION_EXPIRED'
    : isCartNotFoundError(msg)
    ? 'CART_NOT_FOUND'
    : /invalid otp|wrong otp|otp/i.test(msg)
    ? 'OTP_ERROR'
    : 'TOOL_ERROR';
  err.status = err.code === 'SESSION_EXPIRED' ? 401 : err.code === 'MCP_SESSION_STALE' ? 404 : 400;
  err.data = payload;
  throw err;
}

export function extractCartIdFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const direct = deepFindValue(payload, ['cartId', 'cart_id', 'cartID', 'activeCartId', 'shoppingCartId']);
  if (direct && (typeof direct === 'string' || typeof direct === 'number')) {
    const clean = String(direct).trim();
    if (clean && !/^(null|undefined|none|0)$/i.test(clean)) return clean;
  }
  for (const containerKey of ['cart', 'activeCart', 'shoppingCart', 'currentCart']) {
    const c = deepFindValue(payload, [containerKey]);
    if (c && typeof c === 'object' && !Array.isArray(c)) {
      const nestedId = c.cartId || c.cart_id || c.cartID || c.id;
      if (nestedId && (typeof nestedId === 'string' || typeof nestedId === 'number')) {
        const clean = String(nestedId).trim();
        if (clean && !/^(null|undefined|none|0)$/i.test(clean)) return clean;
      }
    }
  }
  return '';
}

function captureSessionContext(account, payload, meta = {}) {
  if (!account || !payload || typeof payload !== 'object') return;
  if (account.id && !store.state.accounts.some((a) => a.id === account.id)) return;
  if (isCartNotFoundError(payload) && !meta._skipCartClear && account.cartId) {
    account.cartId = '';
    store.saveSoon();
    return;
  }
  const cid = extractCartIdFromPayload(payload);
  if (cid && cid !== String(account.cartId || '')) {
    account.cartId = cid;
    store.saveSoon();
  }
  if (!meta.skipStoreCapture) {
    const selStore = deepFindValue(payload, ['selectedStore', 'selected_store']);
    if (selStore && typeof selStore === 'object') {
      account.selectedStore = selStore;
      store.saveSoon();
    }
    const selAddr = deepFindValue(payload, ['selectedAddress', 'selected_address']);
    if (selAddr && typeof selAddr === 'object') {
      account.selectedAddress = selAddr;
      store.saveSoon();
    }
  }
}

function schemaAcceptsCartId(toolName) {
  const schema = liveToolsMap.get(toolName)?.inputSchema;
  if (!schema?.properties) return false;
  const cartKeys = ['cartId', 'cart_id', 'cartID', 'activeCartId', 'shoppingCartId'];
  if (cartKeys.some((k) => Boolean(schema.properties[k]))) return true;
  for (const wKey of ['request', 'input', 'payload', 'req', 'body']) {
    const wProps = schema.properties[wKey]?.properties;
    if (wProps && cartKeys.some((k) => Boolean(wProps[k]))) return true;
  }
  return false;
}

export async function callDominosTool(toolName, args = {}, account = null, meta = {}) {
  const transportKey = meta.transportKey || account?.id || 'shared';
  const callMeta = { ...meta, transportKey };
  await ensureMcpInitialized(callMeta);
  if (!liveToolsList.length && !meta._skipSchemaRefresh) {
    await fetchAndCacheLiveTools(callMeta);
  }
  const rawWithSession = { ...args };
  if (account?.sessionToken && toolName !== 'manage-auth-otp') {
    rawWithSession.sessionToken = account.sessionToken;
  }
  if (
    account?.cartId &&
    toolName !== 'manage-auth-otp' &&
    toolName !== 'initialize-shopping-cart' &&
    rawWithSession.cartId === undefined &&
    (schemaAcceptsCartId(toolName) || meta._forceCartId)
  ) {
    rawWithSession.cartId = account.cartId;
  }
  const finalArgs = meta._rawArgs ? rawWithSession : adaptArgsToSchema(toolName, rawWithSession);

  try {
    const { result, latencyMs, viaProxy } = await mcpJsonRpc(
      'tools/call',
      { name: toolName, arguments: finalArgs },
      callMeta
    );
    const unwrapped = unwrapToolPayload(result);
    captureSessionContext(account, unwrapped, callMeta);
    recordMcpDebug({
      tool: toolName,
      ok: result?.isError !== true,
      latencyMs,
      viaProxy,
      args: maskSensitive(finalArgs),
      responsePreview: JSON.stringify(maskSensitive(unwrapped)).slice(0, 600)
    });
    assertToolNotError(result, toolName);
    if (isMcpTransportSessionError(unwrapped)) {
      const staleErr = new Error(String(unwrapped.error || unwrapped.message || 'MCP transport session dropped.'));
      staleErr.code = 'MCP_SESSION_STALE';
      staleErr.status = 404;
      staleErr.data = unwrapped;
      throw staleErr;
    }
    const inlineExp =
      toolName !== 'manage-auth-otp' &&
      toolName !== 'refresh-auth-token' &&
      isSessionAuthError(unwrapped);
    if (inlineExp) {
      const expErr = new Error(String(unwrapped.error || unwrapped.message || 'Domino\'s OTP session required or expired.'));
      expErr.code = 'SESSION_EXPIRED';
      expErr.status = 401;
      expErr.data = unwrapped;
      throw expErr;
    }
    // If Domino's returned an inline "Cart ID does not exist" error, clear the dead cartId right away
    if (account && isCartNotFoundError(unwrapped) && !meta._skipCartClear) {
      account.cartId = '';
      store.saveSoon();
    }
    return { ok: true, data: unwrapped, argsSent: maskSensitive(finalArgs), latencyMs, viaProxy, source: 'live_mcp' };
  } catch (err) {
    err.argsSent = err.argsSent || maskSensitive(finalArgs);
    err.toolSchemaInfo = err.toolSchemaInfo || getToolDebugInfo(toolName);
    recordMcpDebug({
      tool: toolName,
      ok: false,
      latencyMs: err.latencyMs || 0,
      args: maskSensitive(finalArgs),
      responsePreview: `${err.code || 'ERR'}: ${err.message}`
    });
    // Immediately purge stale cartId if Domino's reports cart does not exist
    if (account && account.cartId && isCartNotFoundError(err.message) && !meta._skipCartClear) {
      account.cartId = '';
      store.saveSoon();
    }
    // Auto-recover ONCE if Domino's invalidated THIS account's transport Mcp-Session-Id (never kills OTP sessionToken or other accounts!)
    if ((err.code === 'MCP_SESSION_STALE' || isMcpTransportSessionError(err.message)) && !meta._retriedStaleSession) {
      closeMcpTransportSession(transportKey);
      return await callDominosTool(toolName, args, account, { ...meta, transportKey, _retriedStaleSession: true });
    }
    if (
      err.code === 'SESSION_EXPIRED' &&
      account?.sessionToken &&
      toolName !== 'refresh-auth-token' &&
      !meta._retriedRefresh &&
      !meta.skipAutoExpire
    ) {
      let explicitAuthRejected = false;
      const runRefreshRpc = async () => {
        const refreshArgs = adaptArgsToSchema('refresh-auth-token', { sessionToken: account.sessionToken });
        return await mcpJsonRpc(
          'tools/call',
          { name: 'refresh-auth-token', arguments: refreshArgs },
          callMeta
        );
      };
      try {
        let refreshed = await runRefreshRpc();
        let rData = unwrapToolPayload(refreshed.result);
        if (isMcpTransportSessionError(rData)) {
          closeMcpTransportSession(transportKey);
          await ensureMcpInitialized(callMeta);
          refreshed = await runRefreshRpc();
          rData = unwrapToolPayload(refreshed.result);
        }
        assertToolNotError(refreshed.result, 'refresh-auth-token');
        if (isSessionAuthError(rData)) {
          explicitAuthRejected = true;
          throw new Error(String(rData?.error || rData?.message || 'Refresh rejected: OTP session expired.'));
        }
        captureSessionContext(account, rData, { skipStoreCapture: true });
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
          account.sessionToken = newTok.trim();
          account.lastRefreshedAt = new Date().toISOString();
          account.status = 'active';
          account.lastError = '';
          store.saveSoon();
          const retrySource = { ...args, sessionToken: account.sessionToken };
          if (account.cartId && retrySource.cartId === undefined && toolName !== 'initialize-shopping-cart' && (schemaAcceptsCartId(toolName) || meta._forceCartId)) {
            retrySource.cartId = account.cartId;
          }
          const retryArgs = adaptArgsToSchema(toolName, retrySource);
          const retry = await mcpJsonRpc('tools/call', { name: toolName, arguments: retryArgs }, callMeta);
          const retryData = unwrapToolPayload(retry.result);
          captureSessionContext(account, retryData, callMeta);
          assertToolNotError(retry.result, toolName);
          if (isSessionAuthError(retryData)) {
            explicitAuthRejected = true;
            throw new Error(String(retryData?.error || retryData?.message || 'Session still expired after refresh.'));
          }
          return { ok: true, data: retryData, argsSent: maskSensitive(retryArgs), latencyMs: retry.latencyMs, viaProxy: retry.viaProxy, source: 'live_mcp', refreshed: true };
        }
        // No renewed token string returned and no explicit auth error: keep session intact (don't falsely nuke!)
        err.message = String(rData?.error || rData?.message || err.message || 'Refresh returned no new token.');
      } catch (refreshErr) {
        const isTransient = ['RATE_LIMITED', 'TIMEOUT', 'UPSTREAM_ERROR', 'CLOUDFRONT_BLOCKED', 'PROXY_AUTH_FAILED', 'MCP_SESSION_STALE'].includes(refreshErr.code);
        if (explicitAuthRejected || (!isTransient && (refreshErr.code === 'SESSION_EXPIRED' || refreshErr.status === 401))) {
          account.status = 'expired';
          account.lastError = `Token refresh rejected: ${refreshErr.message}`;
          menuLeaseCounts.delete(account.id);
          unpinAccountFromUsers(account.id);
          store.save();
          err.message = `Domino's OTP session expired and could not be refreshed (${refreshErr.message}). Verify a fresh OTP in Admin → Sessions & Live OTP.`;
        } else {
          // Keep sessionToken & active/cooldown status untouched on transient/inconclusive refresh errors!
          account.lastError = `Transient refresh note: ${refreshErr.message}`;
          store.saveSoon();
          err.message = refreshErr.message || err.message;
        }
      }
    }
    throw err;
  }
}

export async function sendOrVerifyOtpSmart({ action = 'SEND', phone, otp }, meta = {}) {
  const act = String(action || 'SEND').toUpperCase();
  const inner = act === 'VERIFY'
    ? { action: 'VERIFY', mobile: String(phone), otp: String(otp) }
    : { action: 'SEND', mobile: String(phone) };

  await ensureMcpInitialized(meta);
  if (!liveToolsList.length) await fetchAndCacheLiveTools(meta);

  // Primary exact Domino's MCP shape confirmed from live tools/list: { request: { action, mobile, otp } }
  const candidates = [
    { args: { request: inner }, raw: false },
    { args: { request: inner }, raw: true },
    { args: inner, raw: false },
    { args: { request: { ...inner, action: act.toLowerCase() } }, raw: true }
  ];

  const attempts = [];
  let lastErr = null;
  for (const cand of candidates) {
    try {
      const resp = await callDominosTool('manage-auth-otp', cand.args, null, { ...meta, _rawArgs: cand.raw, _skipSchemaRefresh: true });
      const errText = resp.data && typeof resp.data === 'object' ? (resp.data.error || '') : '';
      if (errText && /mobile.*required|action.*required|invalid action|missing.*mobile|missing.*action/i.test(String(errText))) {
        attempts.push({ argsSent: resp.argsSent, error: String(errText) });
        lastErr = Object.assign(new Error(String(errText)), { status: 400, code: 'OTP_REJECTED', data: resp.data, argsSent: resp.argsSent });
        continue;
      }
      return { ...resp, attempts, toolSchemaInfo: getToolDebugInfo('manage-auth-otp') };
    } catch (err) {
      lastErr = err;
      attempts.push({
        argsSent: err.argsSent || maskSensitive(cand.args),
        error: err.message
      });
      const isValidationOnly = /mobile.*required|action.*required|invalid action|missing.*mobile|missing.*action|request.*required/i.test(err.message || '');
      if (!isValidationOnly) break;
    }
  }
  if (lastErr) {
    lastErr.attempts = attempts;
    lastErr.toolSchemaInfo = getToolDebugInfo('manage-auth-otp');
    throw lastErr;
  }
  throw new Error('OTP call failed without response.');
}

function findArrayByKeys(obj, keys = [], maxDepth = 4) {
  if (!obj || typeof obj !== 'object' || maxDepth < 0) return [];
  for (const k of keys) {
    if (Array.isArray(obj[k]) && obj[k].length) return obj[k];
  }
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const inner = findArrayByKeys(val, keys, maxDepth - 1);
      if (inner.length) return inner;
    }
  }
  return [];
}

/**
 * Pure helper to classify a Domino's account as 'fresh' | 'used' | 'old'
 * strictly from REAL data returned by order history, saved addresses, and reorder items.
 */
export function extractAccountHistoryStats({ ordersPayload = null, addressesPayload = null, verifyData = null, balancePayload = null } = {}) {
  const orderKeys = ['recentOrders', 'orders', 'orderHistory', 'pastOrders', 'reorderOrders'];
  const addrKeys = ['addressResponse', 'savedAddresses', 'addresses', 'deliveryAddresses', 'addressList'];

  const ordersFromTool = Array.isArray(ordersPayload) ? ordersPayload : findArrayByKeys(ordersPayload, orderKeys);
  const ordersFromVerify = findArrayByKeys(verifyData, orderKeys);
  const mergedOrders = ordersFromTool.length ? ordersFromTool : ordersFromVerify;

  const addrsFromTool = Array.isArray(addressesPayload) ? addressesPayload : findArrayByKeys(addressesPayload, addrKeys);
  const addrsFromVerify = findArrayByKeys(verifyData, addrKeys);
  const mergedAddrs = addrsFromTool.length ? addrsFromTool : addrsFromVerify;

  const hasSelectedAddr = Boolean(deepFindValue(verifyData, ['selectedAddress', 'selected_address']));
  const ordersCount = mergedOrders.length;
  const addressesCount = Math.max(mergedAddrs.length, hasSelectedAddr ? 1 : 0);

  let reorderItemsCount = 0;
  for (const ord of mergedOrders) {
    const items = findArrayByKeys(ord, ['items', 'products', 'lineItems', 'orderItems', 'cartItems'], 2);
    reorderItemsCount += items.length > 0 ? items.length : 1;
  }

  const walletVal = deepFindValue(balancePayload, ['walletBalance', 'piggybankBalance', 'balance']);
  const loyaltyVal = deepFindValue(balancePayload, ['loyaltyPoints', 'points', 'availablePoints']);
  const walletBalance = walletVal !== undefined && Number.isFinite(Number(walletVal)) ? Number(walletVal) : null;
  const loyaltyPoints = loyaltyVal !== undefined && Number.isFinite(Number(loyaltyVal)) ? Number(loyaltyVal) : null;

  let category = 'fresh';
  let reason = '0 recent orders, 0 saved addresses, 0 reorder items';
  if (ordersCount >= 3) {
    category = 'old';
    reason = `${ordersCount} recent orders found (${addressesCount} saved address(es), ${reorderItemsCount} reorder item(s))`;
  } else if (ordersCount >= 1 || addressesCount >= 1 || reorderItemsCount >= 1) {
    category = 'used';
    reason = `${ordersCount} order(s), ${addressesCount} saved address(es), ${reorderItemsCount} reorder item(s)`;
  }

  return {
    category,
    ordersCount,
    addressesCount,
    reorderItemsCount,
    hasOrders: ordersCount > 0,
    hasSavedAddresses: addressesCount > 0,
    walletBalance,
    loyaltyPoints,
    reason
  };
}

/**
 * Automatically checks Domino's order history (reorder), saved addresses, and wallet/loyalty balance
 * as soon as an account session is saved/logged in, classifies it as fresh/used/old, and persists the result.
 */
export async function classifyAccountLive(account, { verifyData = null, userId = 'admin_bypass' } = {}) {
  if (!account || !account.sessionToken) {
    return { ok: false, error: 'Account has no active sessionToken to inspect.' };
  }
  const sourcesChecked = [];
  const probeErrors = [];
  let ordersPayload = null;
  let addressesPayload = null;
  let balancePayload = null;

  if (verifyData && typeof verifyData === 'object') sourcesChecked.push('otp-verify-response');

  const probes = [
    ['get-recent-orders-for-reorder', (d) => { ordersPayload = d; }],
    ['get-saved-addresses', (d) => { addressesPayload = d; }],
    ['get-wallet-and-loyalty-balance', (d) => { balancePayload = d; }]
  ];

  for (const [toolName, assign] of probes) {
    try {
      const resp = await callDominosTool(toolName, {}, account, { userId });
      assign(resp.data);
      sourcesChecked.push(toolName);
    } catch (err) {
      probeErrors.push({ tool: toolName, error: err.message });
    }
  }

  if (!sourcesChecked.length) {
    account.classification = {
      ...(account.classification || {}),
      detectedAt: new Date().toISOString(),
      status: 'failed',
      sourcesChecked: [],
      probeErrors,
      reason: `Auto-detect could not reach Domino's tools: ${probeErrors.map((e) => e.error).join('; ').slice(0, 220)}`
    };
    store.save();
    return { ok: false, classification: account.classification, category: account.category, categorySource: account.categorySource || 'manual' };
  }

  const stats = extractAccountHistoryStats({ ordersPayload, addressesPayload, verifyData, balancePayload });
  account.category = stats.category;
  account.categorySource = 'auto_detected';
  if (stats.walletBalance !== null) account.walletBalance = stats.walletBalance;
  if (stats.loyaltyPoints !== null) account.loyaltyPoints = stats.loyaltyPoints;
  account.classification = {
    detectedAt: new Date().toISOString(),
    status: 'auto_detected',
    ordersCount: stats.ordersCount,
    addressesCount: stats.addressesCount,
    reorderItemsCount: stats.reorderItemsCount,
    hasOrders: stats.hasOrders,
    hasSavedAddresses: stats.hasSavedAddresses,
    reason: stats.reason,
    sourcesChecked,
    probeErrors
  };
  store.save();
  return { ok: true, category: account.category, categorySource: account.categorySource, classification: account.classification };
}

// ---------- Multi-User Session Router (Sticky User Affinity + Round-Robin + Location Coalescing) ----------
const menuLeaseCounts = new Map();
const accountMenuQueues = new Map();

/**
 * Exclusive per-account mutex for store-binding + cart coordinate push + menu sync.
 * Ensures two different coordinates never overwrite the same Domino's session's cartId mid-flight.
 */
async function withAccountMenuLock(accountId, fn) {
  if (!accountId) return await fn();
  const prev = accountMenuQueues.get(accountId) || Promise.resolve();
  let release;
  const gate = new Promise((r) => { release = r; });
  const tail = prev.then(() => gate, () => gate);
  accountMenuQueues.set(accountId, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (accountMenuQueues.get(accountId) === tail) accountMenuQueues.delete(accountId);
  }
}
const menuLastUsedAt = new Map();
const userSessionMap = new Map(); // userId -> { accountId, assignedAt, lastUsedAt }
const inFlightLocationResolves = new Map();
const locationStoreCache = new Map();
const routerMetrics = {
  liveFetches: 0,
  cacheHits: 0,
  coalescedHits: 0,
  failovers: 0,
  lastAssignedLabel: '',
  lastAssignedAt: null
};

const ANON_USER_IDS = new Set(['', 'guest', 'system', 'system_autosync', 'anon', 'admin_bypass']);

function isTrackableUserId(userId) {
  return Boolean(userId && !ANON_USER_IDS.has(String(userId)));
}

export function unpinAccountFromUsers(accountId) {
  if (!accountId) return;
  for (const [uid, entry] of userSessionMap.entries()) {
    if (entry?.accountId === accountId) userSessionMap.delete(uid);
  }
}

export function getUserAssignedSession(userId) {
  if (!isTrackableUserId(userId)) return null;
  const entry = userSessionMap.get(String(userId));
  if (!entry?.accountId) return null;
  const acc = store.state.accounts.find((a) => a.id === entry.accountId && a.status === 'active' && a.sessionToken);
  if (!acc) {
    userSessionMap.delete(String(userId));
    return null;
  }
  return acc;
}

function getAssignedUserCounts() {
  const counts = new Map();
  for (const [uid, entry] of userSessionMap.entries()) {
    if (!entry?.accountId) continue;
    const accExists = store.state.accounts.some((a) => a.id === entry.accountId && a.status === 'active' && a.sessionToken);
    if (!accExists) {
      userSessionMap.delete(uid);
      continue;
    }
    counts.set(entry.accountId, (counts.get(entry.accountId) || 0) + 1);
  }
  return counts;
}

function getActiveSessionsOrdered(excludeIds = new Set()) {
  const now = Date.now();
  let recovered = false;
  for (const a of store.state.accounts) {
    if (a.status === 'cooldown' && a.cooldownUntil && Date.parse(a.cooldownUntil) <= now && a.sessionToken) {
      a.status = 'active';
      a.cooldownUntil = null;
      recovered = true;
    }
  }
  if (recovered) store.saveSoon();
  const active = store.state.accounts.filter(
    (a) => a.status === 'active' && a.sessionToken && !excludeIds.has(a.id)
  );
  const pinnedCounts = getAssignedUserCounts();
  return active.sort((a, b) => {
    const menuOnlyDiff = Number(Boolean(b.menuOnly)) - Number(Boolean(a.menuOnly));
    if (menuOnlyDiff !== 0) return menuOnlyDiff;
    const busyDiff = (menuLeaseCounts.get(a.id) || 0) - (menuLeaseCounts.get(b.id) || 0);
    if (busyDiff !== 0) return busyDiff;
    const pinDiff = (pinnedCounts.get(a.id) || 0) - (pinnedCounts.get(b.id) || 0);
    if (pinDiff !== 0) return pinDiff;
    const cartDiff = Number(Boolean(b.cartId)) - Number(Boolean(a.cartId));
    if (cartDiff !== 0) return cartDiff;
    return (menuLastUsedAt.get(a.id) || 0) - (menuLastUsedAt.get(b.id) || 0);
  });
}

function getAnyActiveSession(excludeIds = new Set()) {
  return getActiveSessionsOrdered(excludeIds)[0] || null;
}

function acquireMenuSession(excludeIds = new Set(), { userId = '', preferredAccountId = '' } = {}) {
  let acc = null;
  // 1) Explicit preferred session (e.g. keep resolveStoreLive -> syncLiveMenuForStore on the exact same session!)
  if (preferredAccountId && !excludeIds.has(preferredAccountId)) {
    acc = store.state.accounts.find(
      (a) => a.id === preferredAccountId && a.status === 'active' && a.sessionToken
    ) || null;
  }
  // 2) Dedicated menuOnly session (if admin assigned one for searching/refining menus only!)
  if (!acc) {
    acc = getActiveSessionsOrdered(excludeIds).find((a) => Boolean(a.menuOnly)) || null;
  }
  // 3) Sticky user-to-session affinity (same user keeps the same Domino's session until it expires/fails over)
  if (!acc && isTrackableUserId(userId)) {
    const pinned = getUserAssignedSession(userId);
    if (pinned && !excludeIds.has(pinned.id)) acc = pinned;
  }
  // 4) Least-busy / least-assigned round-robin fallback
  if (!acc) acc = getAnyActiveSession(excludeIds);
  if (!acc) return null;

  const now = Date.now();
  menuLeaseCounts.set(acc.id, (menuLeaseCounts.get(acc.id) || 0) + 1);
  menuLastUsedAt.set(acc.id, now);
  if (isTrackableUserId(userId)) {
    const uidKey = String(userId);
    const prev = userSessionMap.get(uidKey);
    userSessionMap.set(uidKey, {
      accountId: acc.id,
      assignedAt: prev?.accountId === acc.id ? prev.assignedAt : new Date(now).toISOString(),
      lastUsedAt: new Date(now).toISOString()
    });
  }
  routerMetrics.lastAssignedLabel = acc.label || `Account ${String(acc.phone || '').slice(-4)}`;
  routerMetrics.lastAssignedAt = new Date(now).toISOString();
  return acc;
}

function releaseMenuSession(acc) {
  if (!acc?.id) return;
  const next = Math.max(0, (menuLeaseCounts.get(acc.id) || 0) - 1);
  if (next === 0) menuLeaseCounts.delete(acc.id);
  else menuLeaseCounts.set(acc.id, next);
}

export function getSessionRouterStats() {
  let busyLeases = 0;
  for (const count of menuLeaseCounts.values()) busyLeases += count;
  const userAssignments = [];
  const assignedUsersByAccount = {};
  for (const [uid, entry] of userSessionMap.entries()) {
    const acc = store.state.accounts.find((a) => a.id === entry.accountId && a.status === 'active' && a.sessionToken);
    if (!acc) {
      userSessionMap.delete(uid);
      continue;
    }
    const usr = store.state.users.find((u) => u.id === uid);
    userAssignments.push({
      userId: uid,
      userName: usr?.name || uid,
      userEmail: usr?.email || '',
      accountId: acc.id,
      accountLabel: acc.label || acc.phone,
      menuOnly: Boolean(acc.menuOnly),
      assignedAt: entry.assignedAt,
      lastUsedAt: entry.lastUsedAt
    });
    if (!assignedUsersByAccount[acc.id]) assignedUsersByAccount[acc.id] = [];
    assignedUsersByAccount[acc.id].push(usr?.name || usr?.email || uid);
  }
  const activeAccs = store.state.accounts.filter((a) => a.status === 'active' && a.sessionToken);
  const dedicatedMenuSessions = activeAccs.filter((a) => Boolean(a.menuOnly)).length;
  return {
    strategy: dedicatedMenuSessions > 0 ? 'dedicated_menu_session' : 'sticky_user_round_robin',
    activePoolSize: activeAccs.length,
    dedicatedMenuSessions,
    busyLeases,
    cachedAreas: locationStoreCache.size,
    pinnedUsersCount: userAssignments.length,
    userAssignments,
    assignedUsersByAccount,
    liveFetches: routerMetrics.liveFetches,
    cacheHits: routerMetrics.cacheHits,
    coalescedHits: routerMetrics.coalescedHits,
    failovers: routerMetrics.failovers,
    lastAssignedLabel: routerMetrics.lastAssignedLabel || null,
    lastAssignedAt: routerMetrics.lastAssignedAt || null
  };
}

export function getCachedMenuForKey(keyOrStoreId) {
  const k = String(keyOrStoreId || '').trim();
  if (!k) return null;
  if (store.state.menuCache?.[k]) return store.state.menuCache[k];
  // Fallback scan matching real store.storeId or store.cacheKey
  for (const entry of Object.values(store.state.menuCache || {})) {
    if (!entry?.store) continue;
    if (String(entry.store.storeId || '') === k || String(entry.store.cacheKey || '') === k) {
      return entry;
    }
  }
  return null;
}

export function purgeSessionRuntimeCaches(accountId = null, accountLabel = '') {
  if (accountId === null) {
    menuLeaseCounts.clear();
    menuLastUsedAt.clear();
    userSessionMap.clear();
    locationStoreCache.clear();
    inFlightLocationResolves.clear();
    inFlightMenuSync.clear();
    routerMetrics.lastAssignedLabel = '';
    routerMetrics.lastAssignedAt = null;
    store.state.menuCache = {};
    closeMcpTransportSession();
    return { clearedAll: true, cachedAreas: 0, activePoolSize: 0 };
  }
  menuLeaseCounts.delete(accountId);
  menuLastUsedAt.delete(accountId);
  unpinAccountFromUsers(accountId);
  closeMcpTransportSession(accountId);
  if (accountLabel && routerMetrics.lastAssignedLabel === accountLabel) {
    routerMetrics.lastAssignedLabel = '';
    routerMetrics.lastAssignedAt = null;
  }
  for (const [locKey, entry] of locationStoreCache.entries()) {
    const entryAccId = entry?.result?.assignedSessionId || '';
    const entryLabel = entry?.result?.assignedSessionLabel || '';
    const entryCacheKey = entry?.result?.store?.cacheKey || '';
    if (
      entryAccId === accountId ||
      (accountLabel && entryLabel === accountLabel) ||
      entryCacheKey === `sess_${accountId}` ||
      !store.state.accounts.some((a) => a.status === 'active' && a.sessionToken)
    ) {
      locationStoreCache.delete(locKey);
    }
  }
  if (store.state.menuCache?.[`sess_${accountId}`]) {
    delete store.state.menuCache[`sess_${accountId}`];
  }
  const remainingActive = store.state.accounts.filter((a) => a.status === 'active' && a.sessionToken).length;
  if (remainingActive === 0) {
    locationStoreCache.clear();
    store.state.menuCache = {};
    routerMetrics.lastAssignedLabel = '';
    routerMetrics.lastAssignedAt = null;
    closeMcpTransportSession();
  }
  return { clearedAll: remainingActive === 0, cachedAreas: locationStoreCache.size, activePoolSize: remainingActive };
}

// Official fallback store ID documented directly in Domino's India MCP `resolve-delivery-store` schema description:
// "Falls back to store 6585R when none is resolved." Used ONLY to bootstrap a cartId, never shown as the user's store.
export const DOMINOS_BOOTSTRAP_STORE_ID = '6585R';

/**
 * Extracts a REAL product item ({ skuId, sizeId, menuType, quantity: 1, toppings: [], childItems: [] })
 * from any live Domino's MCP response or cached menu so `initialize-shopping-cart` can bootstrap a real cartId.
 * Prefers classic/Margherita pizzas when available. Returns null if no real SKU is present (zero invented SKUs).
 */
export function extractSeedCartItem(payload, sourceLabel = 'live_mcp') {
  if (!payload || typeof payload !== 'object') return null;
  const list = extractList(payload);
  const candidates = [];
  for (const raw of list.slice(0, 60)) {
    if (!raw || typeof raw !== 'object') continue;
    const obj = raw.product && typeof raw.product === 'object' && !Array.isArray(raw.product) ? raw.product : raw;
    const sizes = Array.isArray(obj.sizes) ? obj.sizes : Array.isArray(obj.skuSizes) ? obj.skuSizes : Array.isArray(obj.variants) ? obj.variants : [];
    const firstSize = sizes.find((s) => s && (s.skuId || s.sku_id || s.sizeId || s.size_id || s.id)) || sizes[0] || null;
    const skuId = extractDisplayText(
      firstSize?.skuId || firstSize?.sku_id || obj.variantSkuId || obj.skuId || obj.sku_id || obj.sku || obj.productCode || obj.code
    );
    if (!skuId || /^(null|undefined|none|0)$/i.test(skuId)) continue;
    // Skip category navigation cards that aren't orderable items
    if (/^(BESTSELLERS?|VEG_PIZZAS?|NON_VEG_PIZZAS?|COMBOS?|SIDES|BEVERAGES?|DESSERTS?|SEE_MORE|SHOW_ALL|MORE|VIEW_ALL)$/i.test(skuId)) {
      continue;
    }
    const sizeId = extractDisplayText(firstSize?.sizeId ?? firstSize?.size_id ?? obj.sizeId ?? obj.size_id ?? firstSize?.id) || '2';
    const rawMenuType = String(obj.menuType || obj.menu_type || 'MAIN').toUpperCase();
    const menuType = ['MAIN', 'DYNAMIC_COMBO', 'LOYALTY'].includes(rawMenuType) ? rawMenuType : 'MAIN';
    const name = extractDisplayText(obj.name || obj.productName || obj.itemName || obj.title || '');
    const isClassic = /margherita|classic|cheese|farmhouse|peppy\s*paneer/i.test(name);
    const isMain = menuType === 'MAIN';
    const score = (isMain ? 10 : 0) + (isClassic ? 20 : 0) + (firstSize ? 5 : 0);
    candidates.push({
      score,
      item: {
        skuId,
        sizeId,
        menuType,
        quantity: 1,
        toppings: [],
        childItems: []
      },
      name,
      source: sourceLabel
    });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.score - a.score);
  return { ...candidates[0].item, _name: candidates[0].name || '', _source: candidates[0].source };
}

function getCachedOrConfiguredSeedItem() {
  // 1) Optional explicit seed SKU configured via env/settings
  const envSku = String(process.env.DOMINOS_SEED_SKU || store.state.settings?.bootstrapSeedSku || '').trim();
  if (envSku) {
    const envSize = String(process.env.DOMINOS_SEED_SIZE_ID || store.state.settings?.bootstrapSeedSizeId || '2').trim();
    return { skuId: envSku, sizeId: envSize || '2', menuType: 'MAIN', quantity: 1, toppings: [], childItems: [], _source: 'configured_seed' };
  }
  // 2) Real previously synced item from menuCache (zero invented SKUs)
  for (const entry of Object.values(store.state.menuCache || {})) {
    const items = Array.isArray(entry?.items) ? entry.items : [];
    if (!items.length) continue;
    const preferred =
      items.find((i) => i.menuType !== 'DYNAMIC_COMBO' && /margherita|classic/i.test(String(i.name || ''))) ||
      items.find((i) => i.menuType !== 'DYNAMIC_COMBO' && (i.variantSkuId || i.skuId)) ||
      items[0];
    if (!preferred) continue;
    const sz = Array.isArray(preferred.sizes) && preferred.sizes[0] ? preferred.sizes[0] : null;
    const cr = Array.isArray(sz?.crusts) && sz.crusts[0] ? sz.crusts[0] : null;
    const skuId = String(cr?.skuId || sz?.skuId || preferred.variantSkuId || preferred.skuId || '').trim();
    const sizeId = String(cr?.sizeId || sz?.sizeId || '2').trim();
    if (skuId) {
      return {
        skuId,
        sizeId: sizeId || '2',
        menuType: ['MAIN', 'DYNAMIC_COMBO', 'LOYALTY'].includes(String(preferred.menuType || '').toUpperCase()) ? String(preferred.menuType).toUpperCase() : 'MAIN',
        quantity: 1,
        toppings: [],
        childItems: [],
        _name: preferred.name || '',
        _source: 'menu_cache'
      };
    }
  }
  return null;
}

/**
 * Safely obtains a REAL cartId from Domino's MCP tools for an authenticated session.
 * When forceNew=true, clears any stale/non-existent cached cartId first.
 * If no existing cartId exists, probes read-only tools for storeId + real seed SKU, then calls
 * `initialize-shopping-cart` (empty first, then with real seed item if required) and immediately
 * clears the temporary seed item so it never lingers in the customer's cart.
 * Zero fake/mock cart IDs or invented SKUs are ever used.
 */
async function obtainCartIdForSession(session, meta = {}) {
  const probeLog = [];
  if (!session || !session.sessionToken) {
    return { cartId: '', sessionExpired: true, sessionExpiredMessage: 'No active OTP-verified session.', probeLog: [{ tool: '(none)', ok: false, error: 'No active OTP-verified session' }] };
  }
  if (meta.forceNew && session.cartId) {
    session.cartId = '';
    session.cartHasBootstrapItem = false;
    store.saveSoon();
  } else if (session.cartId) {
    return { cartId: String(session.cartId), sessionExpired: false, probeLog: [{ tool: 'cached', ok: true, cartIdFound: true }] };
  }

  const probeMeta = { ...meta, _skipSchemaRefresh: true, skipUserLimit: true };
  let discoveredStoreId = cleanStoreIdValue(meta.storeId || deepFindValue(session.selectedStore, STORE_ID_KEYS, 4));
  let discoveredSeedItem = null;
  let sessionExpired = false;
  let sessionExpiredMessage = '';

  const previewSafe = (val, maxLen = 220) => {
    try {
      return JSON.stringify(maskSensitive(val)).slice(0, maxLen);
    } catch {
      return String(val ?? '').slice(0, maxLen);
    }
  };

  const buildInitArgs = (seedItem = null, storeIdOverride = '') => {
    const schema = liveToolsMap.get('initialize-shopping-cart')?.inputSchema;
    const schemaHasProps = Boolean(schema?.properties);
    const rawProps = schema?.properties || {};
    const wrapperKey = ['request', 'input', 'payload', 'req', 'body'].find((k) => rawProps[k]?.type === 'object' && rawProps[k]?.properties);
    const targetProps = wrapperKey ? rawProps[wrapperKey].properties : rawProps;
    const args = {};
    const geoLat = toValidCoord(meta.geo?.lat, -90, 90);
    const geoLng = toValidCoord(meta.geo?.lng, -180, 180);
    const fallbackLat = toValidCoord(deepFindValue(session.selectedStore, ['latitude', 'lat'], 4) ?? deepFindValue(session.selectedAddress, ['latitude', 'lat'], 4), -90, 90);
    const fallbackLng = toValidCoord(deepFindValue(session.selectedStore, ['longitude', 'lng', 'lon'], 4) ?? deepFindValue(session.selectedAddress, ['longitude', 'lng', 'lon'], 4), -180, 180);
    const lat = hasValidCoords(geoLat, geoLng) ? geoLat : hasValidCoords(fallbackLat, fallbackLng) ? fallbackLat : null;
    const lng = hasValidCoords(geoLat, geoLng) ? geoLng : hasValidCoords(fallbackLat, fallbackLng) ? fallbackLng : null;
    const sidToUse = cleanStoreIdValue(storeIdOverride || discoveredStoreId) || DOMINOS_BOOTSTRAP_STORE_ID;
    if (lat !== null && (!schemaHasProps || targetProps.latitude)) args.latitude = String(lat);
    if (lng !== null && (!schemaHasProps || targetProps.longitude)) args.longitude = String(lng);
    if (sidToUse && (!schemaHasProps || targetProps.storeId)) args.storeId = String(sidToUse);
    const itemList = seedItem
      ? [{
          skuId: String(seedItem.skuId),
          sizeId: String(seedItem.sizeId || '2'),
          menuType: String(seedItem.menuType || 'MAIN'),
          quantity: 1,
          toppings: [],
          childItems: []
        }]
      : [];
    if (!schemaHasProps || targetProps.cartItems) {
      args.cartItems = targetProps.cartItems?.properties?.cartItems ? { cartItems: itemList } : itemList;
    }
    if (!schemaHasProps || targetProps.applyDefaultPromo) args.applyDefaultPromo = false;
    if (!schemaHasProps || targetProps.useWallet) args.useWallet = false;
    return { args, storeIdUsed: sidToUse };
  };

  const runProbe = async (helperTool, helperArgs = {}, extraMeta = {}) => {
    if (liveToolsList.length && !liveToolsMap.has(helperTool)) return { stopped: false };
    try {
      const resp = await callDominosTool(helperTool, helperArgs, session, { ...probeMeta, ...extraMeta });
      const cid = extractCartIdFromPayload(resp.data);
      const foundSid = cleanStoreIdValue(deepFindValue(resp.data, STORE_ID_KEYS, 5));
      if (foundSid && !discoveredStoreId) {
        discoveredStoreId = foundSid;
        if (!session.selectedStore && foundSid !== DOMINOS_BOOTSTRAP_STORE_ID) {
          session.selectedStore = { storeId: discoveredStoreId };
          store.saveSoon();
        }
      }
      if (!discoveredSeedItem && helperTool !== 'initialize-shopping-cart' && helperTool !== 'get-wallet-and-loyalty-balance' && helperTool !== 'get-saved-addresses') {
        const candSeed = extractSeedCartItem(resp.data, helperTool);
        if (candSeed) discoveredSeedItem = candSeed;
      }
      const keys = resp.data && typeof resp.data === 'object' ? Object.keys(resp.data).slice(0, 12) : [];
      const inlineMsg =
        resp.data && typeof resp.data === 'object'
          ? String(resp.data.error || resp.data.message || '').slice(0, 160)
          : '';
      if (cid) {
        session.cartId = cid;
        store.saveSoon();
      }
      probeLog.push({
        tool: helperTool,
        ok: true,
        keys,
        cartIdFound: Boolean(session.cartId),
        ...(resp.refreshed ? { tokenRefreshed: true } : {}),
        ...(foundSid ? { storeIdFound: foundSid } : {}),
        ...(discoveredSeedItem && helperTool === discoveredSeedItem._source ? { seedSkuFound: discoveredSeedItem.skuId } : {}),
        ...(inlineMsg && !cid ? { message: inlineMsg } : {}),
        ...(!cid ? { preview: previewSafe(resp.data, 200) } : {})
      });
      return { stopped: Boolean(session.cartId), data: resp.data };
    } catch (err) {
      probeLog.push({
        tool: helperTool,
        ok: false,
        code: err.code || 'ERR',
        error: String(err.message || '').slice(0, 200)
      });
      if (err.code === 'SESSION_EXPIRED') {
        sessionExpired = true;
        sessionExpiredMessage = String(err.message || 'Domino\'s session expired.');
        return { stopped: true };
      }
      return { stopped: false };
    }
  };

  const pGeoLat = toValidCoord(meta.geo?.lat, -90, 90);
  const pGeoLng = toValidCoord(meta.geo?.lng, -180, 180);
  const probeGeoArgs = hasValidCoords(pGeoLat, pGeoLng)
    ? { latitude: String(pGeoLat), longitude: String(pGeoLng) }
    : {};

  // 1) Probe read-only session tools FIRST to grab any existing cartId, real storeId, AND a real seed SKU!
  const readOnlyProbes = [
    ...(!meta.forceNew ? [['get-existing-cart', probeGeoArgs]] : []),
    ['get-saved-addresses', {}],
    ['get-combos', probeGeoArgs],
    ['get-bestsellers', { type: 'BESTSELLER' }],
    ['get-previously-ordered-items', {}],
    ['get-recent-orders-for-reorder', {}],
    ['get-loyalty-menu', { page: 1 }],
    ['get-wallet-and-loyalty-balance', {}]
  ];
  const realDiscoveredSid = () =>
    discoveredStoreId && discoveredStoreId !== DOMINOS_BOOTSTRAP_STORE_ID ? String(discoveredStoreId) : '';

  for (const [tName, tArgs] of readOnlyProbes) {
    if ((await runProbe(tName, tArgs)).stopped) {
      return { cartId: String(session.cartId || ''), discoveredStoreId: realDiscoveredSid(), sessionExpired, sessionExpiredMessage, probeLog };
    }
  }

  // Fallback to real cached/configured seed SKU if none of the read-only tools returned one
  if (!discoveredSeedItem) {
    discoveredSeedItem = getCachedOrConfiguredSeedItem();
  }

  // 2) Create a brand-new real cart via `initialize-shopping-cart` (uses discovered storeId or Domino's documented fallback 6585R)
  const { args: emptyInitArgs, storeIdUsed } = buildInitArgs(null);
  if (emptyInitArgs.storeId) {
    const emptyRes = await runProbe('initialize-shopping-cart', emptyInitArgs, { _skipCartClear: true });
    if (emptyRes.stopped && session.cartId) {
      session.cartHasBootstrapItem = false;
      store.saveSoon();
      return { cartId: String(session.cartId), discoveredStoreId: realDiscoveredSid(), sessionExpired, sessionExpiredMessage, probeLog };
    }
  }

  // 3) If empty cart init didn't return a cartId, retry with the real seed item and immediately clear it afterward!
  if (!sessionExpired && discoveredSeedItem) {
    const { args: seedInitArgs } = buildInitArgs(discoveredSeedItem, storeIdUsed);
    const seedRes = await runProbe('initialize-shopping-cart', seedInitArgs, { _skipCartClear: true });
    if (seedRes.stopped && session.cartId) {
      const createdCartId = String(session.cartId);
      let cleared = false;
      try {
        const { args: clearArgs } = buildInitArgs(null, realDiscoveredSid() || storeIdUsed);
        const clearResp = await callDominosTool(
          'initialize-shopping-cart',
          { ...clearArgs, cartId: createdCartId },
          session,
          { ...probeMeta, _forceCartId: true, _skipCartClear: true }
        );
        const clearErr = clearResp?.data && typeof clearResp.data === 'object' ? String(clearResp.data.error || '') : '';
        cleared = !clearErr;
        const clearSid = cleanStoreIdValue(deepFindValue(clearResp?.data, STORE_ID_KEYS, 5));
        if (clearSid && clearSid !== DOMINOS_BOOTSTRAP_STORE_ID && !discoveredStoreId) {
          discoveredStoreId = clearSid;
        }
      } catch {
        cleared = false;
      }
      const finalCartId = String(session.cartId || createdCartId);
      session.cartHasBootstrapItem = !cleared;
      store.saveSoon();
      probeLog.push({
        tool: 'bootstrap-seed-cart',
        ok: true,
        storeIdUsed,
        ...(realDiscoveredSid() ? { discoveredStoreId: realDiscoveredSid() } : {}),
        seedSkuId: discoveredSeedItem.skuId,
        seedSource: discoveredSeedItem._source,
        cartIdFound: true,
        bootstrapCleared: cleared
      });
      return { cartId: finalCartId, discoveredStoreId: realDiscoveredSid(), sessionExpired, sessionExpiredMessage, probeLog };
    }
  } else if (!sessionExpired && !discoveredSeedItem) {
    probeLog.push({
      tool: 'initialize-shopping-cart:seed',
      ok: false,
      skipped: true,
      storeIdUsed,
      error: 'No real seed SKU found from Domino\'s tools or menuCache yet (configure DOMINOS_SEED_SKU or store.settings.bootstrapSeedSku if Domino\'s rejects empty carts on fresh accounts).'
    });
  }

  return { cartId: String(session.cartId || ''), discoveredStoreId: realDiscoveredSid(), sessionExpired, sessionExpiredMessage, probeLog };
}

/**
 * 100% REAL location & Domino's store resolution with multi-user round-robin session leasing,
 * ~110m GPS-grid request coalescing, TTL caching, and automatic session failover.
 * Zero mock stores or mock coordinates anywhere.
 */
export async function resolveStoreLive({ searchQuery, lat, lng, placeId, forceRefresh = false, preferredAccountId = '' }, userId = 'guest') {
  let geo = null;

  const inLat = toValidCoord(lat, -90, 90);
  const inLng = toValidCoord(lng, -180, 180);
  if (hasValidCoords(inLat, inLng)) {
    try {
      geo = await reverseGeocodeIndia(inLat, inLng);
    } catch {
      geo = {
        placeId: null,
        name: `${inLat.toFixed(5)}, ${inLng.toFixed(5)}`,
        displayName: `Coordinates ${inLat.toFixed(5)}, ${inLng.toFixed(5)}`,
        lat: inLat,
        lng: inLng,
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
    const err = new Error('Please share your GPS coordinates or enter a valid 6-digit pincode / area.');
    err.code = 'LOCATION_REQUIRED';
    err.status = 400;
    throw err;
  }

  const geoLat = toValidCoord(geo?.lat, -90, 90);
  const geoLng = toValidCoord(geo?.lng, -180, 180);
  const hasRealCoords = hasValidCoords(geoLat, geoLng);
  const locKey = hasRealCoords
    ? `${geoLat.toFixed(3)}:${geoLng.toFixed(3)}`
    : placeId
    ? `p:${placeId}`
    : `q:${String(searchQuery || '').trim().toLowerCase()}`;

  const ttlMs = (store.state.settings.menuTtlSeconds || 180) * 1000;
  const cachedLoc = locationStoreCache.get(locKey);
  if (!forceRefresh && cachedLoc && Date.now() - cachedLoc.at < ttlMs) {
    routerMetrics.cacheHits += 1;
    // Also ensure the current user gets pinned to an active session if they aren't yet
    if (isTrackableUserId(userId) && !getUserAssignedSession(userId) && cachedLoc.result?.assignedSessionId) {
      const cachedAcc = store.state.accounts.find((a) => a.id === cachedLoc.result.assignedSessionId && a.status === 'active' && a.sessionToken);
      if (cachedAcc) {
        userSessionMap.set(String(userId), {
          accountId: cachedAcc.id,
          assignedAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString()
        });
      }
    }
    return { ...cachedLoc.result, fromCache: true };
  }

  if (inFlightLocationResolves.has(locKey)) {
    routerMetrics.coalescedHits += 1;
    return await inFlightLocationResolves.get(locKey);
  }

  const mcpArgs = placeId && !String(placeId).startsWith('osm:') && !String(placeId).startsWith('om:') && !String(placeId).startsWith('pin:') && !String(placeId).startsWith('ph:')
    ? { placeId }
    : hasRealCoords
    ? { latitude: geoLat, longitude: geoLng }
    : { searchQuery: geo?.pincode || geo?.name || searchQuery };

  const resolveJob = (async () => {
    const excludeIds = new Set();
    const maxAttempts = Math.max(1, Math.min(3, getActiveSessionsOrdered().length || 1));
    let lastErr = null;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const session = acquireMenuSession(excludeIds, {
        userId,
        preferredAccountId: attempt === 0 ? preferredAccountId : ''
      });
      if (session) excludeIds.add(session.id);
      let cartProbeLog = [];
      let bootstrapDiscoveredSid = '';
      const resolveAttempts = [];
      const isRealStoreId = (sid) => Boolean(sid && String(sid).trim() && String(sid).trim() !== DOMINOS_BOOTSTRAP_STORE_ID);
      const decorateError = (err, respData = null, argsSent = null) => {
        err.geo = geo;
        if (respData !== null) err.rawData = respData;
        if (argsSent !== null) err.argsSent = argsSent;
        err.toolSchemaInfo = err.toolSchemaInfo || getToolDebugInfo('resolve-delivery-store');
        err.hasActiveSession = Boolean(session);
        err.assignedAccount = session ? session.label : null;
        err.assignedSessionId = session ? session.id : null;
        err.cartProbeLog = cartProbeLog;
        if (resolveAttempts.length) err.resolveAttempts = resolveAttempts;
        if (isRealStoreId(bootstrapDiscoveredSid)) err.discoveredStoreId = bootstrapDiscoveredSid;
        err.toolNames = liveToolsList.map((t) => t.name);
        return err;
      };

      const retryWithFreshCart = async (triggerMsg, overrideArgs = null) => {
        const forceNew = isCartNotFoundError(triggerMsg);
        const discovered = await obtainCartIdForSession(session, {
          userId,
          highLoadBoost: true,
          geo,
          skipStoreCapture: true,
          forceNew
        });
        cartProbeLog = discovered.probeLog;
        if (isRealStoreId(discovered.discoveredStoreId)) {
          bootstrapDiscoveredSid = String(discovered.discoveredStoreId);
        }
        if (discovered.sessionExpired) {
          const expErr = new Error(discovered.sessionExpiredMessage || "Domino's session expired. Re-verify OTP in Admin → Sessions & Live OTP.");
          expErr.code = 'SESSION_EXPIRED';
          expErr.status = 401;
          throw decorateError(expErr);
        }
        if (!discovered.cartId) return null;
        const retryPayload = overrideArgs ? { ...overrideArgs } : { ...mcpArgs };
        return await callDominosTool(
          'resolve-delivery-store',
          { ...retryPayload, cartId: discovered.cartId },
          session,
          { userId, highLoadBoost: true, _forceCartId: true, skipStoreCapture: true }
        );
      };

      const pickBestPredictionPlaceId = (parsedObj) => {
        const preds = Array.isArray(parsedObj?.store?.predictions) ? parsedObj.store.predictions : [];
        if (!preds.length) return parsedObj?.firstPlaceId || '';
        const pin = String(geo?.pincode || '').trim();
        const city = String(geo?.city || '').trim().toLowerCase();
        const getPid = (p) => String(p?.placeId || p?.place_id || '').trim();
        const getTxt = (p) => String(p?.description || p?.name || p?.title || p?.address || '').toLowerCase();
        if (pin) {
          const pinMatch = preds.find((p) => getPid(p) && getTxt(p).includes(pin));
          if (pinMatch) return getPid(pinMatch);
        }
        if (city) {
          const cityMatch = preds.find((p) => getPid(p) && getTxt(p).includes(city));
          if (cityMatch) return getPid(cityMatch);
        }
        return parsedObj?.firstPlaceId || getPid(preds.find((p) => getPid(p))) || '';
      };

      const searchHint = String(
        searchQuery ||
          [geo?.name, geo?.suburb, geo?.city].filter((x) => x && !/^-?\d+\.\d+/.test(String(x))).slice(0, 2).join(' ') ||
          geo?.pincode ||
          ''
      ).trim();

      try {
        routerMetrics.liveFetches += 1;
        const stepResult = await withAccountMenuLock(session?.id, async () => {
          // 0) Always ensure session has a REAL cartId BEFORE calling resolve-delivery-store (required: ["cartId"]!)
          if (session && !session.cartId) {
            const discovered = await obtainCartIdForSession(session, {
              userId,
              highLoadBoost: true,
              geo,
              skipStoreCapture: true
            });
            cartProbeLog = discovered.probeLog;
            if (isRealStoreId(discovered.discoveredStoreId)) {
              bootstrapDiscoveredSid = String(discovered.discoveredStoreId);
            }
            if (discovered.sessionExpired) {
              const expErr = new Error(discovered.sessionExpiredMessage || "Domino's session expired. Re-verify OTP in Admin → Sessions & Live OTP.");
              expErr.code = 'SESSION_EXPIRED';
              expErr.status = 401;
              throw decorateError(expErr);
            }
            if (!discovered.cartId) {
              const err = new Error(
                "Domino's required a valid cartId for store lookup, and none of the session tools returned one yet. Open Admin → Proxy & MCP Lab (or Copy JSON) to inspect the live schema."
              );
              err.code = 'CART_ID_REQUIRED';
              err.status = 400;
              throw decorateError(err, { error: 'cartId is required.' }, { sessionToken: '***', request: { latitude: geo?.lat, longitude: geo?.lng } });
            }
          }

          const callResolveWith = async (payloadArgs, stepLabel) => {
            const withCart = {
              ...payloadArgs,
              ...(session?.cartId ? { cartId: String(session.cartId) } : {})
            };
            let r = await callDominosTool('resolve-delivery-store', withCart, session, { userId, highLoadBoost: true, _forceCartId: Boolean(session?.cartId), skipStoreCapture: true });
            const ie = r.data && typeof r.data === 'object' ? String(r.data.error || r.data.message || '') : '';
            if (isCartInvalidOrMissingError(ie) && session) {
              const retried = await retryWithFreshCart(ie, payloadArgs);
              if (retried) r = retried;
            }
            const parsedCheck = extractStoreFromPayload(r.data, geo, session);
            resolveAttempts.push({
              step: stepLabel,
              argKeys: Object.keys(payloadArgs),
              kind: parsedCheck.kind,
              storeIdFound: parsedCheck.store?.storeId || null,
              predictionsCount: Array.isArray(parsedCheck.store?.predictions) ? parsedCheck.store.predictions.length : 0
            });
            return { r, parsed: parsedCheck };
          };

          const hasRealDominosPlaceId =
            placeId &&
            !String(placeId).startsWith('osm:') &&
            !String(placeId).startsWith('om:') &&
            !String(placeId).startsWith('pin:') &&
            !String(placeId).startsWith('ph:');

          // 1) Coords-first when real GPS coordinates are present (exact coords directly reveal the delivering store);
          //    otherwise use real Domino's placeId or searchQuery (leaving lat/lng empty for those).
          const primaryArgs = hasRealDominosPlaceId
            ? { placeId: String(placeId) }
            : hasRealCoords
            ? { latitude: String(geoLat), longitude: String(geoLng) }
            : searchHint && searchHint.length >= 3
            ? { searchQuery: searchHint }
            : mcpArgs;
          const primaryLabel = hasRealDominosPlaceId
            ? 'placeId'
            : hasRealCoords
            ? 'coords'
            : searchHint && searchHint.length >= 3
            ? 'searchQuery'
            : 'default';

          let { r: resp, parsed } = await callResolveWith(primaryArgs, primaryLabel);
          let inlineErr = resp.data && typeof resp.data === 'object' ? String(resp.data.error || resp.data.message || '') : '';

          // 2) If primary returned predictions without a real storeId (or only fallback 6585R), follow up with placeId (NO lat/lng!)
          if (parsed.kind === 'store' && !isRealStoreId(parsed.store?.storeId) && session) {
            const bestPlaceId = pickBestPredictionPlaceId(parsed);
            if (bestPlaceId) {
              try {
                const { r: pResp, parsed: pParsed } = await callResolveWith({ placeId: bestPlaceId }, `${primaryLabel}:placeId`);
                if (pParsed.kind === 'store' && (isRealStoreId(pParsed.store?.storeId) || pParsed.store?.deliverable === false)) {
                  resp = pResp;
                  parsed = pParsed;
                  inlineErr = resp.data && typeof resp.data === 'object' ? String(resp.data.error || resp.data.message || '') : '';
                }
              } catch {
                // fall through to searchQuery fallback
              }
            }
          }

          // 3) Fallback to searchQuery -> placeId (NO lat/lng!) if coords-first/placeId didn't resolve a real storeId
          const canFallbackToSearch =
            parsed.kind !== 'session_required' &&
            !isRealStoreId(parsed.store?.storeId) &&
            !(parsed.kind === 'store' && parsed.store?.deliverable === false) &&
            !(parsed.kind === 'error' && isCartInvalidOrMissingError(parsed.message || inlineErr)) &&
            searchHint &&
            searchHint.length >= 3 &&
            !primaryArgs.searchQuery;

          if (canFallbackToSearch) {
            try {
              const { r: qResp, parsed: qParsed } = await callResolveWith({ searchQuery: searchHint }, 'fallback:searchQuery');
              if (qParsed.kind === 'store' && (isRealStoreId(qParsed.store?.storeId) || qParsed.store?.deliverable === false)) {
                resp = qResp;
                parsed = qParsed;
                inlineErr = resp.data && typeof resp.data === 'object' ? String(resp.data.error || resp.data.message || '') : '';
              } else if (qParsed.kind === 'store' && session) {
                const qPid = pickBestPredictionPlaceId(qParsed);
                if (qPid) {
                  const { r: qpResp, parsed: qpParsed } = await callResolveWith({ placeId: qPid }, 'fallback:placeId');
                  if (qpParsed.kind === 'store' && (isRealStoreId(qpParsed.store?.storeId) || qpParsed.store?.deliverable === false)) {
                    resp = qpResp;
                    parsed = qpParsed;
                    inlineErr = resp.data && typeof resp.data === 'object' ? String(resp.data.error || resp.data.message || '') : '';
                  }
                }
              }
            } catch {
              // keep original parsed response
            }
          }

          if (parsed.kind === 'session_required') {
            const err = new Error(parsed.message);
            err.code = 'SESSION_REQUIRED';
            err.status = 401;
            throw decorateError(err, resp.data, resp.argsSent);
          }
          if (parsed.kind === 'error') {
            if (isCartInvalidOrMissingError(parsed.message || inlineErr)) {
              const err = new Error(
                !session
                  ? "Live store check needs an active Domino's session first. Please check back shortly or sign in as Admin to verify a mobile OTP."
                  : "Domino's required a valid cartId for store lookup, and none of the session tools returned one yet. Open Admin → Proxy & MCP Lab (or Copy JSON) to inspect the live schema."
              );
              err.code = !session ? 'SESSION_REQUIRED' : 'CART_ID_REQUIRED';
              err.status = !session ? 401 : 400;
              throw decorateError(err, resp.data, resp.argsSent);
            }
            const err = new Error(parsed.message);
            err.code = 'TOOL_ERROR';
            err.status = 400;
            throw decorateError(err, resp.data, resp.argsSent);
          }

          if (parsed.store?.deliverable && !isRealStoreId(parsed.store.storeId) && session) {
            const extraCoords = hasRealCoords ? { latitude: String(geoLat), longitude: String(geoLng) } : {};
            const extraCart = session.cartId ? { cartId: String(session.cartId) } : {};
            for (const [probeTool, probeArgs] of [
              ['get-existing-cart', { ...extraCart, ...extraCoords }],
              ['get-combos', { ...extraCart, ...extraCoords }]
            ]) {
              if (isRealStoreId(parsed.store.storeId)) break;
              try {
                const pResp = await callDominosTool(probeTool, probeArgs, session, { userId, skipUserLimit: true, skipStoreCapture: true });
                const sid = cleanStoreIdValue(deepFindValue(pResp.data, STORE_ID_KEYS, 6));
                if (isRealStoreId(sid)) {
                  parsed.store.storeId = sid;
                  parsed.store.cacheKey = sid;
                  if (!parsed.store.name || parsed.store.name.startsWith("Domino's Delivery")) {
                    parsed.store.name = `Domino's Store ${sid}`;
                  }
                }
              } catch {
                // syncLiveMenuForStore runs full Step 0 recovery pipeline
              }
            }
            if (!isRealStoreId(parsed.store.storeId) && isRealStoreId(bootstrapDiscoveredSid)) {
              parsed.store.storeId = bootstrapDiscoveredSid;
              parsed.store.cacheKey = bootstrapDiscoveredSid;
              if (!parsed.store.name || parsed.store.name.startsWith("Domino's Delivery")) {
                parsed.store.name = `Domino's Store ${bootstrapDiscoveredSid}`;
              }
            }
          }
          if (parsed.store?.storeId && session?.cartId && hasRealCoords) {
            session.cartCoordsKey = `${geoLat.toFixed(3)}:${geoLng.toFixed(3)}`;
            store.saveSoon();
          }
          return parsed;
        });

        const out = {
          source: 'live_mcp',
          geo,
          store: stepResult.store,
          assignedSessionId: session?.id || null,
          assignedSessionLabel: session?.label || null
        };
        if (stepResult.store?.storeId || !stepResult.store?.deliverable) {
          locationStoreCache.set(locKey, { at: Date.now(), result: out });
        }
        if (locationStoreCache.size > 200) {
          const oldestKey = locationStoreCache.keys().next().value;
          locationStoreCache.delete(oldestKey);
        }
        return out;
      } catch (err) {
        if (isCartInvalidOrMissingError(err.message || '') && session && !err._retriedCartId && err.code !== 'CART_ID_REQUIRED') {
          try {
            const retry = await retryWithFreshCart(err.message || '');
            if (retry) {
              const parsedRetry = extractStoreFromPayload(retry.data, geo, session);
              if (parsedRetry.kind === 'store') {
                const out = {
                  source: 'live_mcp',
                  geo,
                  store: parsedRetry.store,
                  assignedSessionId: session?.id || null,
                  assignedSessionLabel: session?.label || null
                };
                if (parsedRetry.store?.storeId || !parsedRetry.store?.deliverable) {
                  locationStoreCache.set(locKey, { at: Date.now(), result: out });
                }
                return out;
              }
              if (parsedRetry.kind === 'error') {
                const e2 = new Error(parsedRetry.message);
                e2.code = isCartInvalidOrMissingError(parsedRetry.message) ? 'CART_ID_REQUIRED' : 'TOOL_ERROR';
                e2.status = 400;
                throw decorateError(e2, retry.data, retry.argsSent);
              }
            } else {
              const eMissing = new Error(
                "Domino's required a valid cartId for store lookup, and none of the session tools returned one yet. Open Admin → Proxy & MCP Lab (or Copy JSON) to inspect the live schema."
              );
              eMissing.code = 'CART_ID_REQUIRED';
              eMissing.status = 400;
              err = decorateError(eMissing, err.data || null, err.argsSent || null);
            }
          } catch (retryErr) {
            retryErr._retriedCartId = true;
            err = retryErr;
          }
        }
        decorateError(err);
        if (!session && (err.code === 'MCP_RPC_ERROR' || /sessionToken|unauthoriz|login/i.test(err.message || '') || isCartInvalidOrMissingError(err.message || ''))) {
          err.code = 'SESSION_REQUIRED';
          err.status = 401;
          err.message = "Live store check needs an active Domino's session first. Add one in Admin Panel → Sessions & Live OTP.";
        }
        lastErr = err;
        const canFailover =
          attempt + 1 < maxAttempts &&
          ['SESSION_EXPIRED', 'SESSION_REQUIRED', 'CART_ID_REQUIRED', 'CART_NOT_FOUND'].includes(err.code) &&
          getAnyActiveSession(excludeIds);
        if (canFailover) {
          routerMetrics.failovers += 1;
          continue;
        }
        throw err;
      } finally {
        releaseMenuSession(session);
      }
    }
    throw lastErr || new Error('Could not resolve delivery store.');
  })();

  inFlightLocationResolves.set(locKey, resolveJob);
  try {
    return await resolveJob;
  } finally {
    inFlightLocationResolves.delete(locKey);
  }
}

const inFlightMenuSync = new Map();

export function normalizeIndianMobile(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  return digits;
}

export async function syncLiveMenuForStore(storeInfo, { forceRefresh = false, userId = 'guest', preferredAccountId = '' } = {}) {
  if (!storeInfo) throw new Error("Valid live Domino's store info is required to sync menu.");
  const reqSid = cleanStoreIdValue(storeInfo?.storeId);
  const inLat = toValidCoord(storeInfo?.lat, -90, 90);
  const inLng = toValidCoord(storeInfo?.lng, -180, 180);
  const hasCoords = hasValidCoords(inLat, inLng);
  const geoKey = hasCoords ? `geo_${inLat.toFixed(3)}_${inLng.toFixed(3)}` : '';
  const key = reqSid || storeInfo?.cacheKey || geoKey || (storeInfo?.pincode ? `pin_${String(storeInfo.pincode).replace(/\D/g, '').slice(0, 6)}` : 'live_store');

  const cached = store.state.menuCache[key] || (geoKey ? store.state.menuCache[geoKey] : null) || (reqSid ? store.state.menuCache[reqSid] : null);
  const ttlMs = (store.state.settings.menuTtlSeconds || 180) * 1000;
  const cachedStoreMatches =
    cached &&
    (!reqSid || String(cached.store?.storeId || '') === reqSid) &&
    (reqSid || !hasCoords || !hasValidCoords(cached.store?.lat, cached.store?.lng) || (Math.abs(Number(cached.store.lat) - inLat) < 0.015 && Math.abs(Number(cached.store.lng) - inLng) < 0.015));

  if (!forceRefresh && cachedStoreMatches && cached.items?.length && Date.now() - Date.parse(cached.syncedAt) < ttlMs) {
    return { ...cached, fromCache: true };
  }

  // Coalesce concurrent requests for the SAME store only (different stores run independently in parallel!)
  if (inFlightMenuSync.has(key)) {
    return await inFlightMenuSync.get(key);
  }

  const job = (async () => {
    const excludeIds = new Set();
    const maxSessionAttempts = Math.max(1, Math.min(3, getActiveSessionsOrdered().length || 1));
    let lastAttemptResult = null;

    for (let sessionAttempt = 0; sessionAttempt < maxSessionAttempts; sessionAttempt += 1) {
      const session = acquireMenuSession(excludeIds, {
        userId,
        preferredAccountId: sessionAttempt === 0 ? preferredAccountId : ''
      });
      if (session) excludeIds.add(session.id);
      let sawSessionFailoverErr = false;

      const attemptOutcome = await withAccountMenuLock(session?.id, async () => {
      try {
        const previewPayload = (val, maxLen = 220) => {
          try {
            return JSON.stringify(maskSensitive(val)).slice(0, maxLen);
          } catch {
            return String(val ?? '').slice(0, maxLen);
          }
        };
        const prevPrices = new Map((cachedStoreMatches ? cached?.items || [] : []).map((i) => [i.skuId, i.basePrice]));
        const allProducts = [];
        const attempts = [];
        const sampleKeys = {};
        let menuError = null;
        let page = 1;
        const maxPages = 8;

        const enrichStoreFromPayload = (data) => {
          if (!data || typeof data !== 'object') return;
          if (!cleanStoreIdValue(storeInfo.storeId)) {
            const sid = cleanStoreIdValue(deepFindValue(data, STORE_ID_KEYS, 5));
            if (sid) storeInfo.storeId = sid;
          }
          if (!storeInfo.name || storeInfo.name.startsWith("Domino's Delivery") || storeInfo.name.startsWith("Domino's Store")) {
            const sName = extractDisplayText(deepFindValue(data, ['storeName', 'storeDisplayName', 'outletName', 'branchName'], 4));
            if (sName) storeInfo.name = sName;
          }
        };

        const isRateLimitErr = (err) =>
          Boolean(err && (err.code === 'RATE_LIMITED' || err.status === 429 || /rate limit|429/i.test(String(err.message || ''))));

        let hitRateLimit = false;

        const buildBaseStoreArgs = () => {
          const base = {};
          const ownLat = toValidCoord(storeInfo?.lat, -90, 90);
          const ownLng = toValidCoord(storeInfo?.lng, -180, 180);
          const hasOwnCoords = hasValidCoords(ownLat, ownLng);
          const sid = cleanStoreIdValue(storeInfo?.storeId) || (!hasOwnCoords ? cleanStoreIdValue(deepFindValue(session?.selectedStore, STORE_ID_KEYS, 4)) : '') || '';
          const fbLat = toValidCoord(deepFindValue(session?.selectedStore, ['latitude', 'lat'], 4) ?? deepFindValue(session?.selectedAddress, ['latitude', 'lat'], 4), -90, 90);
          const fbLng = toValidCoord(deepFindValue(session?.selectedStore, ['longitude', 'lng', 'lon'], 4) ?? deepFindValue(session?.selectedAddress, ['longitude', 'lng', 'lon'], 4), -180, 180);
          const lat = hasOwnCoords ? ownLat : hasValidCoords(fbLat, fbLng) ? fbLat : null;
          const lng = hasOwnCoords ? ownLng : hasValidCoords(fbLat, fbLng) ? fbLng : null;
          if (sid) base.storeId = String(sid);
          if (lat !== null) base.latitude = String(lat);
          if (lng !== null) base.longitude = String(lng);
          return base;
        };

        const callMenuToolSafe = async (toolName, toolArgs = {}) => {
          const schema = liveToolsMap.get(toolName)?.inputSchema;
          const schemaHasProps = Boolean(schema?.properties);
          const rawProps = schema?.properties || {};
          const wrapperKey = ['request', 'input', 'payload', 'req', 'body'].find((k) => rawProps[k]?.type === 'object' && rawProps[k]?.properties);
          const targetProps = wrapperKey ? rawProps[wrapperKey].properties : rawProps;
          const baseArgs = buildBaseStoreArgs();
          const mergedArgs = { ...toolArgs };
          const skipGeoForResolve =
            toolName === 'resolve-delivery-store' &&
            Boolean(mergedArgs.addressId || mergedArgs.searchQuery || mergedArgs.placeId);
          for (const [k, v] of Object.entries(baseArgs)) {
            if (skipGeoForResolve && (k === 'latitude' || k === 'longitude')) continue;
            if (mergedArgs[k] === undefined && (!schemaHasProps || targetProps[k])) {
              mergedArgs[k] = v;
            }
          }
          const metaOpts = { userId, skipUserLimit: true, skipStoreCapture: true };
          const extractInlineErr = (data) => {
            if (!data || typeof data !== 'object') return '';
            if (typeof data.error === 'string' && data.error.trim()) return data.error.trim();
            if (typeof data.error === 'object' && data.error?.message) return String(data.error.message).trim();
            if (data.success === false && typeof data.message === 'string' && data.message.trim()) return data.message.trim();
            return '';
          };

          const retryFreshCart = async (triggerMsg) => {
            if (!session) return null;
            const discovered = await obtainCartIdForSession(session, {
              ...metaOpts,
              storeId: cleanStoreIdValue(storeInfo?.storeId),
              geo: storeInfo,
              forceNew: isCartNotFoundError(triggerMsg)
            });
            if (discovered.sessionExpired) {
              sawSessionFailoverErr = true;
              throw Object.assign(new Error(discovered.sessionExpiredMessage || "Domino's session expired."), { code: 'SESSION_EXPIRED', status: 401 });
            }
            if (!discovered.cartId) return null;
            const retry = await callDominosTool(toolName, { ...mergedArgs, cartId: discovered.cartId }, session, { ...metaOpts, _forceCartId: true });
            const retryErr = extractInlineErr(retry.data);
            if (retryErr) retry.inlineError = retryErr;
            enrichStoreFromPayload(retry.data);
            return retry;
          };

          try {
            const res = await callDominosTool(toolName, mergedArgs, session, metaOpts);
            const inlineErr = extractInlineErr(res.data);
            if (isCartInvalidOrMissingError(inlineErr) && session) {
              const retried = await retryFreshCart(inlineErr);
              if (retried) return retried;
            }
            if (inlineErr) res.inlineError = inlineErr;
            enrichStoreFromPayload(res.data);
            return res;
          } catch (err) {
            if (err.code === 'SESSION_EXPIRED') sawSessionFailoverErr = true;
            if (isRateLimitErr(err)) hitRateLimit = true;
            if (isCartInvalidOrMissingError(err.message || '') && session && !isRateLimitErr(err)) {
              const retried = await retryFreshCart(err.message || '');
              if (retried) return retried;
            }
            throw err;
          }
        };
        const callBrowseSafe = (browseArgs) => callMenuToolSafe('browse-menu', browseArgs);

        const KNOWN_CAT_NAV_ID_RE = /^(BESTSELLERS?|VEG_PIZZAS?|NON_VEG_PIZZAS?|GARLIC_BREADS?_SIDES|GARLIC_BREADS?_DIPS|GARLIC_BREADS?|TACOS?_PARCELS?|BEVERAGES?_DESSERTS|BEVERAGES?|DESSERTS?|SIDES|SEE_MORE|SHOW_ALL|MORE|VIEW_ALL|COMBOS?|PIZZA_MANIA|MEALS|PASTA|BURGERS|CHICKEN|WINGS|DIPS|CRUSTS|OFFERS|DEALS|VALUE_MEALS|FEASTS|LUNCH|NEW_LAUNCHES?)$/i;
        const SEE_MORE_CAT_RE = /^(SEE_MORE|SHOW_ALL|MORE|VIEW_ALL)$/i;
        const CAT_CARD_KEYS = new Set([
          'id', 'name', 'title', 'displayName', 'label', 'image', 'imageUrl', 'image_url', 'icon', 'thumbnail',
          'count', 'productsCount', 'itemCount', 'slug', 'param', 'parentId', 'hasSubCategories', 'subCategories',
          'categoryId', 'curatedCategoryId', 'category_id', 'categoryCode', 'type', 'nodeType', 'isCategory',
          'isActive', 'available', '_catLabel', '_paramHint', 'sequence', 'sortOrder', 'order', 'description', 'subtitle'
        ]);

        const extractCategoryNavId = (x) => {
          if (!x || typeof x !== 'object') return '';
          return extractDisplayText(x.curatedCategoryId || x.categoryId || x.category_id || x.categoryCode || x.code || x.skuId || x.id);
        };

        const hasDirectPrice = (x) => {
          if (!x || typeof x !== 'object') return false;
          for (const k of ['price', 'sellingPrice', 'selling_price', 'finalPrice', 'final_price', 'offerPrice', 'offer_price', 'basePrice', 'mrp', 'minPrice', 'startingPrice', 'comboPrice', 'discountedPrice', 'amount']) {
            if (parseMoneyNum(x[k]) > 0) return true;
          }
          if (parseMoneyNum(x.pricing?.price ?? x.pricing?.finalPrice ?? x.priceDetails?.price ?? 0) > 0) return true;
          for (const k of ['sizes', 'skuSizes', 'variants', 'options']) {
            if (Array.isArray(x[k]) && x[k].some((s) => parseMoneyNum(s?.price ?? s?.sellingPrice ?? s?.finalPrice ?? s?.offerPrice ?? s?.mrp ?? s?.amount ?? 0) > 0)) {
              return true;
            }
          }
          return false;
        };

        const hasNestedProducts = (x) => {
          if (!x || typeof x !== 'object') return false;
          for (const k of ['products', 'curatedProducts', 'productsList', 'productList', 'items', 'subCategories', 'comboProducts', 'bestsellerProducts']) {
            if (Array.isArray(x[k]) && x[k].length > 0) return true;
          }
          return false;
        };

        const isCategoryNavObject = (x, responseMeta = null) => {
          if (!x || typeof x !== 'object') return false;
          if (hasDirectPrice(x)) return false;
          if (hasNestedProducts(x)) return true;
          if (x.curatedCategoryId || x.categoryId || x.category_id || x.categoryCode || x.isCategory) return true;
          if (String(x.type || x.nodeType || '').toUpperCase() === 'CATEGORY') return true;
          const cid = extractCategoryNavId(x);
          const name = extractDisplayText(x.name || x.title || x.displayName || x.label);
          if (cid && KNOWN_CAT_NAV_ID_RE.test(cid)) return true;
          if (name && /^(show\s*all\s*categories|see\s*more|view\s*all|all\s*categories)$/i.test(name)) return true;
          const kindMeta = String(responseMeta?.kind || '').toUpperCase();
          if (cid && name && /CATEGOR/.test(kindMeta)) return true;
          const keys = Object.keys(x);
          if (
            cid && name &&
            !x.skuId && !x.sku_id && x.isVeg === undefined && x.veg === undefined &&
            keys.length <= 10 && keys.every((k) => CAT_CARD_KEYS.has(k))
          ) {
            return true;
          }
          return false;
        };

        const tagCategoryLabel = (item, label) => {
          if (!item || typeof item !== 'object' || !label) return item;
          const cleanLbl = extractDisplayText(label);
          if (!cleanLbl || /^\d+$/.test(cleanLbl) || /^menu$/i.test(cleanLbl)) return item;
          const existing = extractDisplayText(item.categoryName || item.category || item._catLabel);
          if (existing && !/^\d+$/.test(existing) && !/^menu$/i.test(existing)) return item;
          return { ...item, _catLabel: cleanLbl };
        };

    const summarizeSchema = (schema) => {
      if (!schema || typeof schema !== 'object') return null;
      const rawProps = schema.properties || {};
      const wrapperKey = ['request', 'input', 'payload', 'req', 'body'].find((k) => rawProps[k]?.type === 'object' && rawProps[k]?.properties);
      const target = wrapperKey ? rawProps[wrapperKey] : schema;
      const tProps = target.properties || {};
      const propInfo = {};
      for (const [k, spec] of Object.entries(tProps).slice(0, 16)) {
        propInfo[k] = {
          type: spec?.type || 'any',
          ...(Array.isArray(spec?.enum) ? { enum: spec.enum.slice(0, 12) } : {})
        };
      }
      return {
        wrapperKey: wrapperKey || null,
        required: Array.isArray(target.required) ? target.required : [],
        additionalProperties: target.additionalProperties !== false,
        properties: propInfo
      };
    };

    const getBrowseSchemaSummary = () => summarizeSchema(liveToolsMap.get('browse-menu')?.inputSchema);
    const winningSpecByKind = { numeric: null, slug: null };
    let sampleCategory = null;

    const extractParamHint = (data) => {
      const p = String(data?.param || data?.data?.param || '').trim();
      if (p === 'categoryId' || p === 'curatedCategoryId') return p;
      return '';
    };

    const getCategoryKind = (cid, paramHint = '') => {
      if (paramHint === 'categoryId') return 'numeric';
      if (paramHint === 'curatedCategoryId') return 'slug';
      return /^\d+$/.test(String(cid || '')) ? 'numeric' : 'slug';
    };

    const buildCategoryCandidates = (cid, isSeeMore = false, paramHint = '') => {
      const liveSummary = getBrowseSchemaSummary();
      const props = Object.keys(liveSummary?.properties || {});
      const hasCuratedCat = !props.length || props.includes('curatedCategoryId');
      const hasCategoryId = !props.length || props.includes('categoryId');
      const hasShowAll = !props.length || props.includes('showAll');
      const hasPage = !props.length || props.includes('page');
      const hasPageSize = !props.length || props.includes('pageSize');
      const paging = { ...(hasPage ? { page: 1 } : {}), ...(hasPageSize ? { pageSize: 50 } : {}) };
      const preferCategoryId = paramHint === 'categoryId' || (!paramHint && /^\d+$/.test(String(cid || '')));

      const rawList = [];
      if (isSeeMore) {
        if (hasShowAll && hasCuratedCat) rawList.push({ label: 'seeMore:showAll+curatedCategoryId', build: (id) => ({ showAll: true, curatedCategoryId: id, ...paging }) });
        if (hasCuratedCat) rawList.push({ label: 'seeMore:curatedCategoryId', build: (id) => ({ curatedCategoryId: id, ...paging }) });
        if (hasCategoryId) rawList.push({ label: 'seeMore:categoryId', build: (id) => ({ categoryId: id, ...paging }) });
      } else if (preferCategoryId) {
        if (hasCategoryId) rawList.push({ label: 'categoryId', build: (id) => ({ categoryId: id, ...paging }) });
        if (hasCuratedCat) rawList.push({ label: 'curatedCategoryId', build: (id) => ({ curatedCategoryId: id, ...paging }) });
      } else {
        if (hasCuratedCat) rawList.push({ label: 'curatedCategoryId', build: (id) => ({ curatedCategoryId: id, ...paging }) });
        if (hasCategoryId) rawList.push({ label: 'categoryId', build: (id) => ({ categoryId: id, ...paging }) });
        if (hasShowAll && hasCuratedCat) rawList.push({ label: 'showAll+curatedCategoryId', build: (id) => ({ showAll: true, curatedCategoryId: id, ...paging }) });
      }
      const seenJson = new Set();
      const deduped = [];
      for (const c of rawList) {
        const rawArgs = c.build(cid);
        const adapted = liveToolsMap.has('browse-menu') ? adaptArgsToSchema('browse-menu', { ...buildBaseStoreArgs(), ...rawArgs }) : rawArgs;
        const sig = JSON.stringify(adapted);
        if (!seenJson.has(sig) && Object.keys(adapted).length > 0) {
          seenJson.add(sig);
          deduped.push(c);
        }
      }
      return deduped.slice(0, isSeeMore ? 3 : 3);
    };

    const MAX_CAT_FETCHES = 60;
    const seenCatIds = new Set();
    let totalCatFetches = 0;

    const classifyResponseItems = (list, label, responseMeta = null) => {
      const products = [];
      const newSubCats = [];
      const paramHint = extractParamHint(responseMeta);
      for (const item of list) {
        if (isCategoryNavObject(item, responseMeta) && !hasNestedProducts(item)) {
          const subId = extractCategoryNavId(item);
          if (subId && !seenCatIds.has(subId)) {
            newSubCats.push(paramHint ? { ...item, _paramHint: paramHint } : item);
          }
        } else {
          products.push(tagCategoryLabel(item, label));
        }
      }
      return { products, newSubCats };
    };

    const fetchSingleCategory = async (cat, isSeeMore = false) => {
      const cid = extractCategoryNavId(cat);
      const label = String(cat?.name || cat?.title || cat?.displayName || cid).trim();
      const paramHint = cat?._paramHint || '';
      const catKind = getCategoryKind(cid, paramHint);
      if (!cid || totalCatFetches >= MAX_CAT_FETCHES || hitRateLimit) return [];
      const locked = !isSeeMore && winningSpecByKind[catKind];
      const candidates = locked ? [locked] : buildCategoryCandidates(cid, isSeeMore, paramHint);
      const discoveredCats = [];
      for (const cand of candidates) {
        if (totalCatFetches >= MAX_CAT_FETCHES || hitRateLimit) break;
        totalCatFetches += 1;
        const reqArgs = cand.build(cid);
        try {
          const cRes = await callBrowseSafe(reqArgs);
          const cList = extractList(cRes.data);
          if (cRes.inlineError && !cList.length) {
            if (!menuError) menuError = cRes.inlineError;
            attempts.push({ args: reqArgs, cand: cand.label, ok: false, error: cRes.inlineError });
            continue;
          }
          const { products, newSubCats } = classifyResponseItems(cList, isSeeMore ? '' : label, cRes.data);
          const embeddedSubCats = extractCategoryList(cRes.data);
          const seenLocal = new Set(newSubCats.map((sc) => extractCategoryNavId(sc)).filter(Boolean));
          for (const ec of embeddedSubCats) {
            const eid = extractCategoryNavId(ec);
            if (eid && !seenCatIds.has(eid) && !seenLocal.has(eid)) {
              seenLocal.add(eid);
              newSubCats.push(ec);
            }
          }
          attempts.push({ args: reqArgs, cand: cand.label, ok: true, count: cList.length, products: products.length, newCats: newSubCats.length });
          if (products.length) {
            allProducts.push(...products);
            if (!isSeeMore && !winningSpecByKind[catKind]) winningSpecByKind[catKind] = cand;
            for (const sc of newSubCats) discoveredCats.push(sc);
            break;
          }
          if (newSubCats.length) {
            if (!isSeeMore && !winningSpecByKind[catKind]) winningSpecByKind[catKind] = cand;
            for (const sc of newSubCats) discoveredCats.push(sc);
            break;
          }
        } catch (catErr) {
          attempts.push({ args: reqArgs, cand: cand.label, ok: false, error: catErr.message });
          if (isRateLimitErr(catErr)) {
            hitRateLimit = true;
            if (!menuError) menuError = catErr.message;
            break;
          }
        }
      }
      return discoveredCats;
    };

    const catPriority = (cat) => {
      const name = String(cat?.name || '').toLowerCase();
      if (/^veg\s*pizza/.test(name)) return 1;
      if (/^non[-\s]*veg\s*pizza/.test(name)) return 2;
      if (/pizza\s*mania/.test(name)) return 3;
      if (/garlic\s*bread/.test(name)) return 4;
      if (/taco|parcel/.test(name)) return 5;
      if (/cheese\s*burst/.test(name)) return 6;
      if (/cheese\s*volcano|cheese\s*lava/.test(name)) return 7;
      if (/bestseller|recommended/.test(name)) return 8;
      if (/combo|meal|deal|feast/.test(name)) return 9;
      if (/dessert/.test(name)) return 10;
      if (/beverage/.test(name)) return 11;
      if (/new\s*launch/.test(name)) return 12;
      if (/paneer|chicken|big\s*big/.test(name)) return 13;
      return 20;
    };

    const fetchCategoriesInParallel = async (cats, responseMeta = null) => {
      const queue = [];
      const seeMoreCards = [];
      const parentHint = extractParamHint(responseMeta);
      for (const rawCat of (cats || []).slice(0, 40)) {
        if (!rawCat || typeof rawCat !== 'object') continue;
        const cat = parentHint && !rawCat._paramHint ? { ...rawCat, _paramHint: parentHint } : rawCat;
        if (!sampleCategory) {
          sampleCategory = {
            keys: Object.keys(cat).filter((k) => !k.startsWith('_')).slice(0, 14),
            id: extractCategoryNavId(cat),
            name: String(cat.name || cat.title || '')
          };
        }
        const cid = extractCategoryNavId(cat);
        if (!cid || seenCatIds.has(cid)) continue;
        seenCatIds.add(cid);
        if (hasNestedProducts(cat)) {
          allProducts.push(tagCategoryLabel(cat, String(cat.name || cat.title || cid)));
          continue;
        }
        const name = String(cat.name || cat.title || '').trim();
        if (SEE_MORE_CAT_RE.test(cid) || /^show\s*all\s*categories$/i.test(name)) {
          seeMoreCards.push(cat);
        } else {
          queue.push(cat);
        }
      }

      // Expand SEE_MORE / Show all categories FIRST to discover ALL 24+ numeric categories!
      for (const sm of seeMoreCards.slice(0, 1)) {
        const extra = await fetchSingleCategory(sm, true);
        for (const ec of extra) {
          const eid = extractCategoryNavId(ec);
          if (eid && !seenCatIds.has(eid) && !SEE_MORE_CAT_RE.test(eid)) {
            seenCatIds.add(eid);
            if (hasNestedProducts(ec)) {
              allProducts.push(tagCategoryLabel(ec, String(ec.name || ec.title || eid)));
            } else {
              queue.push(ec);
            }
          }
        }
      }

      // Prioritize numeric full-catalog categories (Veg Pizza, Non-Veg Pizza, Pizza Mania, Garlic Breads & Dips...) ahead of small curated previews
      queue.sort((a, b) => {
        const aNum = /^\d+$/.test(extractCategoryNavId(a)) ? 0 : 1;
        const bNum = /^\d+$/.test(extractCategoryNavId(b)) ? 0 : 1;
        return catPriority(a) - catPriority(b) || aNum - bNum;
      });

      const subQueue = [];
      const runPool = async (items) => {
        let cursor = 0;
        const workers = Array.from({ length: Math.min(6, items.length) }, async () => {
          while (cursor < items.length && totalCatFetches < MAX_CAT_FETCHES && !hitRateLimit) {
            const cat = items[cursor++];
            const extra = await fetchSingleCategory(cat, false);
            for (const sc of extra) {
              const sid = extractCategoryNavId(sc);
              if (sid && !seenCatIds.has(sid)) {
                seenCatIds.add(sid);
                subQueue.push(sc);
              }
            }
          }
        });
        await Promise.all(workers);
      };

      // First warm up one numeric category (if present) and one slug category sequentially so subsequent categories use 1 call each
      const seedNumeric = queue.findIndex((c) => getCategoryKind(extractCategoryNavId(c), c._paramHint) === 'numeric');
      if (seedNumeric >= 0 && !winningSpecByKind.numeric) {
        const [firstNum] = queue.splice(seedNumeric, 1);
        const extra = await fetchSingleCategory(firstNum, false);
        for (const sc of extra) {
          const sid = extractCategoryNavId(sc);
          if (sid && !seenCatIds.has(sid)) {
            seenCatIds.add(sid);
            subQueue.push(sc);
          }
        }
      }
      if (queue.length) await runPool(queue);
      if (subQueue.length && totalCatFetches < MAX_CAT_FETCHES && !hitRateLimit) {
        await runPool(subQueue.splice(0, 18));
      }
    };

    // Step 0: Refine storeId & bind coordinates into the session's cartId BEFORE browse-menu (which strictly requires BOTH storeId & cartId!)
    let prefetchedComboRes = null;
    const validLat0 = toValidCoord(storeInfo?.lat, -90, 90);
    const validLng0 = toValidCoord(storeInfo?.lng, -180, 180);
    const hasCoordsNow = hasValidCoords(validLat0, validLng0);
    const desiredCoordsKey = hasCoordsNow ? `${validLat0.toFixed(3)}:${validLng0.toFixed(3)}` : '';
    const needCartCoordSync = Boolean(
      session &&
        (!storeInfo.storeId || (desiredCoordsKey && session.cartCoordsKey !== desiredCoordsKey))
    );

    const recordStep0 = (label, resObj, errObj = null, extra = {}) => {
      if (errObj) {
        attempts.push({ tool: label, ok: false, error: String(errObj.message || errObj).slice(0, 200), ...extra });
        return;
      }
      const d = resObj?.data;
      const rawSid = d && typeof d === 'object' ? deepFindValue(d, STORE_ID_KEYS, 5) : undefined;
      attempts.push({
        tool: label,
        ok: !resObj?.inlineError,
        keys: d && typeof d === 'object' ? Object.keys(d).slice(0, 12) : [],
        storeIdFound: storeInfo.storeId || null,
        ...(rawSid !== undefined && !storeInfo.storeId ? { storeIdRaw: String(rawSid) } : {}),
        ...(resObj?.inlineError ? { error: resObj.inlineError } : {}),
        ...(!storeInfo.storeId ? { preview: previewPayload(d, 220) } : {}),
        ...extra
      });
    };

    const pushCoordsToResolveStore = async (tag, extraArgs = {}) => {
      if (!session || hitRateLimit || storeInfo.storeId) return null;
      const args = {
        ...(session.cartId ? { cartId: String(session.cartId) } : {}),
        ...extraArgs
      };
      try {
        const rStore = await callMenuToolSafe('resolve-delivery-store', args);
        enrichStoreFromPayload(rStore.data);
        recordStep0(tag, rStore);
        const parsed = extractStoreFromPayload(rStore.data, storeInfo, session);
        if (!storeInfo.storeId && parsed.firstPlaceId) {
          try {
            const pRes = await callMenuToolSafe('resolve-delivery-store', {
              ...(session.cartId ? { cartId: String(session.cartId) } : {}),
              placeId: parsed.firstPlaceId
            });
            enrichStoreFromPayload(pRes.data);
            recordStep0(`${tag}:placeId`, pRes);
            return pRes;
          } catch (pErr) {
            recordStep0(`${tag}:placeId`, null, pErr);
            if (isRateLimitErr(pErr)) hitRateLimit = true;
          }
        }
        return rStore;
      } catch (rsErr) {
        recordStep0(tag, null, rsErr);
        if (isRateLimitErr(rsErr)) hitRateLimit = true;
        return null;
      }
    };

    if (needCartCoordSync && session && !hitRateLimit) {
      const hadPrefilledCart = Boolean(session.cartId);
      if (!session.cartId) {
        try {
          const disc = await obtainCartIdForSession(session, { userId, skipStoreCapture: true, geo: storeInfo });
          if (disc.sessionExpired) {
            menuError = disc.sessionExpiredMessage || "Domino's session expired. Re-verify OTP in Admin → Sessions & Live OTP.";
          }
          if (disc.probeLog?.length) {
            attempts.push({ tool: 'obtain-cart:pre', ok: Boolean(disc.cartId), cartIdFound: Boolean(disc.cartId), probes: disc.probeLog.length });
          }
        } catch (discErr) {
          if (isRateLimitErr(discErr)) hitRateLimit = true;
        }
      }

      // 1) Push current coordinates directly into resolve-delivery-store with the prefilled cartId
      if (!storeInfo.storeId && hasCoordsNow && !hitRateLimit) {
        await pushCoordsToResolveStore('resolve-delivery-store:pre', {
          latitude: String(validLat0),
          longitude: String(validLng0)
        });
      } else if (storeInfo.storeId && desiredCoordsKey && session.cartCoordsKey !== desiredCoordsKey && hasCoordsNow && !hitRateLimit) {
        // StoreId already known, but session's cartId was previously bound to different coords — sync coords silently!
        try {
          await callMenuToolSafe('resolve-delivery-store', {
            ...(session.cartId ? { cartId: String(session.cartId) } : {}),
            storeId: String(storeInfo.storeId),
            latitude: String(validLat0),
            longitude: String(validLng0)
          });
          session.cartCoordsKey = desiredCoordsKey;
          store.saveSoon();
        } catch {
          // non-fatal coord sync
        }
      }

      // 2) If coords alone returned no storeId, try real reverse-geocoded searchQuery (pincode / name / city)
      if (!storeInfo.storeId && !hitRateLimit) {
        const searchHint = String(storeInfo.pincode || storeInfo.city || storeInfo.address || '').trim();
        if (searchHint && searchHint.length >= 3 && !/^Domino's Delivery/i.test(searchHint)) {
          await pushCoordsToResolveStore('resolve-delivery-store:query', {
            searchQuery: searchHint
          });
        }
      }

      // 3) Check get-existing-cart (prefilled cart may already hold storeId or bound store info)
      if (!storeInfo.storeId && !hitRateLimit && (!liveToolsList.length || liveToolsMap.has('get-existing-cart'))) {
        try {
          const ecRes = await callMenuToolSafe('get-existing-cart', {
            ...(session.cartId ? { cartId: String(session.cartId) } : {}),
            ...(hasCoordsNow ? { latitude: String(validLat0), longitude: String(validLng0) } : {})
          });
          enrichStoreFromPayload(ecRes.data);
          recordStep0('get-existing-cart:pre', ecRes);
        } catch (ecErr) {
          recordStep0('get-existing-cart:pre', null, ecErr);
          if (isRateLimitErr(ecErr)) hitRateLimit = true;
        }
      }

      // 4) Call get-combos WITH coordinates & cartId (not empty {}) to extract bound storeId
      if (!storeInfo.storeId && !hitRateLimit) {
        try {
          prefetchedComboRes = await callMenuToolSafe('get-combos', {
            ...(session.cartId ? { cartId: String(session.cartId) } : {}),
            ...(hasCoordsNow ? { latitude: String(validLat0), longitude: String(validLng0) } : {})
          });
          if (prefetchedComboRes.data && typeof prefetchedComboRes.data === 'object') {
            sampleKeys.combos = Object.keys(prefetchedComboRes.data).slice(0, 15);
          }
          enrichStoreFromPayload(prefetchedComboRes.data);
          recordStep0('get-combos:pre', prefetchedComboRes);
        } catch (cPreErr) {
          recordStep0('get-combos:pre', null, cPreErr);
          if (isRateLimitErr(cPreErr)) hitRateLimit = true;
        }
      }

      // 5) If prefilled cartId was UNBOUND (e.g. get-combos returned { storeId: null, count: 0 }), try a fresh real cartId and re-bind coordinates!
      if (!storeInfo.storeId && hadPrefilledCart && !hitRateLimit) {
        const prevCartId = String(session.cartId || '');
        try {
          const fresh = await obtainCartIdForSession(session, {
            userId,
            skipStoreCapture: true,
            geo: storeInfo,
            forceNew: true
          });
          if (!fresh.cartId && !fresh.sessionExpired && prevCartId) {
            session.cartId = prevCartId;
            store.saveSoon();
          }
          attempts.push({ tool: 'obtain-cart:fresh', ok: Boolean(fresh.cartId), cartIdFound: Boolean(fresh.cartId), ...(prevCartId && !fresh.cartId ? { restoredPrevCart: true } : {}) });
          if (fresh.sessionExpired) {
            menuError = fresh.sessionExpiredMessage || "Domino's session expired.";
          } else if (fresh.cartId && hasCoordsNow) {
            await pushCoordsToResolveStore('resolve-delivery-store:freshCart', {
              latitude: String(validLat0),
              longitude: String(validLng0)
            });
            if (!storeInfo.storeId && !hitRateLimit) {
              try {
                const fcRes = await callMenuToolSafe('get-combos', {
                  cartId: String(fresh.cartId),
                  latitude: String(validLat0),
                  longitude: String(validLng0)
                });
                enrichStoreFromPayload(fcRes.data);
                recordStep0('get-combos:freshCart', fcRes);
                if (extractList(fcRes.data).length) prefetchedComboRes = fcRes;
              } catch (fcErr) {
                recordStep0('get-combos:freshCart', null, fcErr);
                if (isRateLimitErr(fcErr)) hitRateLimit = true;
              }
            }
          }
        } catch (fErr) {
          recordStep0('obtain-cart:fresh', null, fErr);
          if (isRateLimitErr(fErr)) hitRateLimit = true;
        }
      }

      // 6) Final read-only storeId discovery fallbacks: saved addresses & order history
      if (!storeInfo.storeId && !hitRateLimit) {
        for (const [histTool, histArgs] of [
          ['get-saved-addresses', {}],
          ['get-previously-ordered-items', {}],
          ['get-recent-orders-for-reorder', {}]
        ]) {
          if (storeInfo.storeId || hitRateLimit) break;
          if (liveToolsList.length && !liveToolsMap.has(histTool)) continue;
          try {
            const hRes = await callMenuToolSafe(histTool, histArgs);
            enrichStoreFromPayload(hRes.data);
            recordStep0(`${histTool}:pre`, hRes);
          } catch (hErr) {
            recordStep0(`${histTool}:pre`, null, hErr);
            if (isRateLimitErr(hErr)) hitRateLimit = true;
          }
        }
      }

      if (storeInfo.storeId) {
        storeInfo.cacheKey = String(storeInfo.storeId);
        if (!storeInfo.name || storeInfo.name.startsWith("Domino's Delivery")) {
          storeInfo.name = `Domino's Store ${storeInfo.storeId}`;
        }
        if (session.cartId && desiredCoordsKey) {
          session.cartCoordsKey = desiredCoordsKey;
          store.saveSoon();
        }
      }
    }

    const browseSchemaSummary = getBrowseSchemaSummary();
    const schemaRequiresStoreId = Boolean(browseSchemaSummary?.required?.includes('storeId'));
    const baseArgsNow = buildBaseStoreArgs();
    const browseReady = Boolean(baseArgsNow.storeId) || (!schemaRequiresStoreId && Boolean(baseArgsNow.latitude && baseArgsNow.longitude));
    if (!browseReady && !menuError) {
      menuError = "Could not determine Domino's storeId for these coordinates yet (browse-menu requires both storeId and cartId). Verify an active OTP session or retry location.";
    }

    const browsePageSize = 50;
    while (browseReady && page <= Math.min(maxPages, 5) && !hitRateLimit) {
      const pageArgs = { showAll: true, page, pageSize: browsePageSize };
      try {
        const res = await callBrowseSafe(pageArgs);
        if (page === 1 && res.data && typeof res.data === 'object') {
          sampleKeys.browsePage1 = Object.keys(res.data).slice(0, 15);
        }
        const list = extractList(res.data);
        const embeddedCats = page === 1 ? extractCategoryList(res.data) : [];
        if (res.inlineError && !list.length && !embeddedCats.length) {
          menuError = res.inlineError;
          attempts.push({ args: pageArgs, ok: false, error: res.inlineError });
          break;
        }
        attempts.push({ args: pageArgs, ok: true, count: list.length, ...(embeddedCats.length ? { cats: embeddedCats.length } : {}) });
        if (!list.length) {
          if (page === 1 && embeddedCats.length) {
            await fetchCategoriesInParallel(embeddedCats, res.data);
          }
          break;
        }
        const catNavItems = page === 1 ? list.filter((x) => isCategoryNavObject(x, res.data) && !hasNestedProducts(x)) : [];
        const nonCatItems = list.filter((x) => !(isCategoryNavObject(x, res.data) && !hasNestedProducts(x)));
        if (nonCatItems.length) allProducts.push(...nonCatItems);
        // Crawl BOTH list category cards AND any sibling categories[] array even when products[] is non-empty!
        if (page === 1 && (catNavItems.length || embeddedCats.length)) {
          const combinedCats = [...catNavItems, ...embeddedCats];
          await fetchCategoriesInParallel(combinedCats, res.data);
          break;
        }
        if (list.length < 30) break;
        page += 1;
      } catch (err) {
        menuError = err.message;
        attempts.push({ args: pageArgs, ok: false, error: err.message });
        break;
      }
    }

    // If primary showAll browse-menu yielded zero items, probe ONLY real schema-supported shapes
    if (browseReady && !allProducts.length && !hitRateLimit) {
      const liveProps = Object.keys(browseSchemaSummary?.properties || {});
      const fallbacks = [
        { page: 1, pageSize: browsePageSize },
        {},
        ...(liveProps.includes('action')
          ? [{ action: 'CURATED_CATEGORIES' }, { action: 'CURATED_PRODUCTS' }, { action: 'SUB_CATEGORIES' }]
          : [])
      ];
      for (const fallbackArgs of fallbacks) {
        if (hitRateLimit) break;
        try {
          const fbRes = await callBrowseSafe(fallbackArgs);
          if (fbRes.data && typeof fbRes.data === 'object') {
            sampleKeys[fallbackArgs.action || (Object.keys(fallbackArgs).length ? 'pagedNoShowAll' : 'baseStoreOnly')] = Object.keys(fbRes.data).slice(0, 15);
          }
          const fbList = extractList(fbRes.data);
          const fbEmbeddedCats = extractCategoryList(fbRes.data);
          if (fbRes.inlineError && !fbList.length && !fbEmbeddedCats.length) {
            if (!menuError) menuError = fbRes.inlineError;
            attempts.push({ args: fallbackArgs, ok: false, error: fbRes.inlineError });
            continue;
          }
          attempts.push({ args: fallbackArgs, ok: true, count: fbList.length, ...(fbEmbeddedCats.length ? { cats: fbEmbeddedCats.length } : {}) });
          if (fbList.length || fbEmbeddedCats.length) {
            const firstCats = fbList.filter((x) => isCategoryNavObject(x, fbRes.data) && !hasNestedProducts(x));
            const firstItems = fbList.filter((x) => !(isCategoryNavObject(x, fbRes.data) && !hasNestedProducts(x)));
            if (firstItems.length) allProducts.push(...firstItems);
            if (firstCats.length || fbEmbeddedCats.length) {
              await fetchCategoriesInParallel([...firstCats, ...fbEmbeddedCats], fbRes.data);
            }
            if (allProducts.length) {
              menuError = null;
              break;
            }
          }
        } catch (fbErr) {
          attempts.push({ args: fallbackArgs, ok: false, error: fbErr.message });
          if (!menuError) menuError = fbErr.message;
          if (isRateLimitErr(fbErr)) {
            hitRateLimit = true;
            break;
          }
        }
      }
    }

    let combos = [];
    let bestsellers = [];
    if (prefetchedComboRes && !prefetchedComboRes.inlineError) {
      combos = extractList(prefetchedComboRes.data);
    }
    if (!combos.length && !hitRateLimit) {
      try {
        const comboRes = await callMenuToolSafe('get-combos', {});
        if (comboRes.data && typeof comboRes.data === 'object') sampleKeys.combos = Object.keys(comboRes.data).slice(0, 15);
        if (comboRes.inlineError) attempts.push({ tool: 'get-combos', ok: false, error: comboRes.inlineError });
        else {
          combos = extractList(comboRes.data);
          if (!combos.length) sampleKeys.combosPreview = previewPayload(comboRes.data, 220);
        }
      } catch (cErr) {
        attempts.push({ tool: 'get-combos', ok: false, error: cErr.message });
        if (isRateLimitErr(cErr)) hitRateLimit = true;
      }
    }
    if (!hitRateLimit) {
      try {
        const bestRes = await callMenuToolSafe('get-bestsellers', { type: 'BESTSELLER' });
        if (bestRes.data && typeof bestRes.data === 'object') {
          sampleKeys.bestsellers = Object.keys(bestRes.data).slice(0, 15);
          if (bestRes.data.data && typeof bestRes.data.data === 'object' && !Array.isArray(bestRes.data.data)) {
            sampleKeys.bestsellersDataKeys = Object.keys(bestRes.data.data).slice(0, 15);
          }
        }
        if (bestRes.inlineError) attempts.push({ tool: 'get-bestsellers', ok: false, error: bestRes.inlineError });
        else {
          bestsellers = extractList(bestRes.data);
          if (!bestsellers.length) sampleKeys.bestsellersPreview = previewPayload(bestRes.data, 220);
        }
      } catch (bErr) {
        attempts.push({ tool: 'get-bestsellers', ok: false, error: bErr.message });
      }
    }

    const firstRawSample = allProducts[0] || combos[0] || bestsellers[0] || null;
    const sampleItemKeys =
      firstRawSample && typeof firstRawSample === 'object'
        ? {
            keys: Object.keys(firstRawSample).slice(0, 20),
            preview: {
              skuId: extractDisplayText(firstRawSample.skuId ?? firstRawSample.id ?? firstRawSample.code) || null,
              name: extractDisplayText(firstRawSample.name ?? firstRawSample.productName ?? firstRawSample.itemName ?? firstRawSample.title) || null,
              price: firstRawSample.price ?? firstRawSample.sellingPrice ?? firstRawSample.basePrice ?? null,
              category: extractDisplayText(firstRawSample.categoryName ?? firstRawSample.category ?? firstRawSample._catLabel) || null
            }
          }
        : null;

    const finalStoreId = cleanStoreIdValue(storeInfo.storeId);
    const resolvedKey = finalStoreId || key;
    const normalized = normalizeLiveMcpMenu({
      store: { ...storeInfo, storeId: finalStoreId, cacheKey: resolvedKey },
      rawProducts: allProducts,
      rawCombos: combos,
      rawBestsellers: bestsellers
    });

    // Track real-time price updates since previous store sync
    const priceChanges = [];
    for (const it of normalized.items) {
      const oldPrice = prevPrices.get(it.skuId);
      if (oldPrice !== undefined && oldPrice !== it.basePrice) {
        priceChanges.push({ skuId: it.skuId, name: it.name, oldPrice, newPrice: it.basePrice });
      }
    }
    normalized.priceChanges = priceChanges;
    if (menuError) {
      if (!normalized.items.length) normalized.menuError = menuError;
      else normalized.menuWarning = `Some catalog items could not refresh: ${menuError}`;
    }
    const finalBase = buildBaseStoreArgs();
    normalized.assignedSessionId = session?.id || null;
    normalized.assignedSessionLabel = session?.label || null;
    normalized.menuDebug = {
      cacheKey: resolvedKey,
      storeId: finalStoreId || finalBase.storeId || '',
      assignedSessionId: session?.id || null,
      assignedSessionLabel: session?.label || null,
      assignedSessionMenuOnly: Boolean(session?.menuOnly),
      sessionAttempt: sessionAttempt + 1,
      baseStoreArgsSent: {
        storeId: finalBase.storeId || null,
        hasLat: Boolean(finalBase.latitude),
        hasLng: Boolean(finalBase.longitude),
        hasCartId: Boolean(session?.cartId)
      },
      menuError: menuError || null,
      rawProductsCount: allProducts.length,
      combosCount: combos.length,
      bestsellersCount: bestsellers.length,
      winningCategoryParam: {
        numeric: winningSpecByKind.numeric?.label || null,
        slug: winningSpecByKind.slug?.label || null
      },
      categoriesDiscovered: seenCatIds.size,
      totalCategoryFetches: totalCatFetches,
      browseSchema: browseSchemaSummary,
      sampleCategory,
      sampleItemKeys,
      sampleComboKeys: combos[0] && typeof combos[0] === 'object' ? Object.keys(combos[0]).slice(0, 20) : null,
      sampleKeys,
      attempts: attempts.slice(0, 40),
      toolNames: liveToolsList.map((t) => t.name),
      hasCartId: Boolean(session?.cartId)
    };

    // Hydrate already-cached local image paths synchronously; download missing images in the background so UI renders fast!
    await captureAndCacheMenuImages(normalized, userId, { background: true });

    // NEVER overwrite or pollute menuCache with an empty broken menu!
    if (normalized.items.length > 0) {
      store.state.menuCache[resolvedKey] = normalized;
      if (key !== resolvedKey) store.state.menuCache[key] = normalized;
      if (geoKey && geoKey !== resolvedKey) store.state.menuCache[geoKey] = normalized;
      // Keep menuCache bounded (max 30 unique entries)
      const cacheKeys = Object.keys(store.state.menuCache);
      if (cacheKeys.length > 60) {
        const sorted = cacheKeys
          .map((ck) => [ck, Date.parse(store.state.menuCache[ck]?.syncedAt || '') || 0])
          .sort((a, b) => a[1] - b[1]);
        for (const [oldCk] of sorted.slice(0, cacheKeys.length - 60)) {
          delete store.state.menuCache[oldCk];
        }
      }
      store.saveSoon();
      return { done: true, value: { ...normalized, fromCache: false } };
    }

    lastAttemptResult = { ...normalized, fromCache: false };
    // Fail over to another active session if this session expired or returned 0 items due to auth/cart/storeId issue
    const canFailover =
      sessionAttempt + 1 < maxSessionAttempts &&
      (sawSessionFailoverErr || isSessionAuthError(menuError) || isCartInvalidOrMissingError(menuError) || !finalStoreId) &&
      getAnyActiveSession(excludeIds);
    if (canFailover) {
      routerMetrics.failovers += 1;
      return { done: false };
    }

    // If live refresh returned 0 items but we have a REAL previously cached menu for this exact store, serve it with a warning!
    if (cachedStoreMatches && cached?.items?.length) {
      return {
        done: true,
        value: {
          ...cached,
          fromCache: true,
          staleFallback: true,
          menuWarning: menuError
            ? `Showing last synced menu (live refresh issue: ${menuError})`
            : 'Showing last synced menu (store returned 0 items just now).'
        }
      };
    }

    return { done: true, value: lastAttemptResult };
      } finally {
        releaseMenuSession(session);
      }
      });
      if (attemptOutcome?.done) return attemptOutcome.value;
    }
    if (cachedStoreMatches && cached?.items?.length) {
      return { ...cached, fromCache: true, staleFallback: true, menuWarning: 'Showing last synced menu.' };
    }
    return lastAttemptResult;
  })();

  inFlightMenuSync.set(key, job);
  try {
    return await job;
  } finally {
    inFlightMenuSync.delete(key);
  }
}

export async function runGiftCardAdapter(
  { action = 'balance', code, pin, amount, orderId, cartId, storeId, sessionToken } = {},
  userId = 'admin_bypass'
) {
  const cfg = store.state.settings.webAdapters || {};
  const act = action === 'apply' ? 'apply' : 'balance';
  const rawUrl = String(act === 'apply' ? cfg.giftCardApplyUrl || '' : cfg.giftCardBalanceUrl || '').trim();
  if (!rawUrl) {
    return {
      ok: false,
      source: 'not_configured',
      message:
        act === 'apply'
          ? 'No Gift Card Apply REST endpoint is configured. Domino\'s India MCP has no gift-card tool — paste your sanitized HAR apply URL in Admin → Proxy & MCP Lab, or apply the card manually on Domino\'s checkout.'
          : 'Gift card balance REST endpoint is not configured yet. Set it in Admin → Proxy & MCP Lab.'
    };
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      throw new Error('URL must start with http:// or https://');
    }
  } catch (err) {
    return {
      ok: false,
      source: 'invalid_url',
      message: `Invalid gift card ${act} URL: ${err.message}`
    };
  }

  let extraHeaders = {};
  if (cfg.giftCardHeadersJson && String(cfg.giftCardHeadersJson).trim()) {
    try {
      const parsedHeaders = JSON.parse(cfg.giftCardHeadersJson);
      if (parsedHeaders && typeof parsedHeaders === 'object' && !Array.isArray(parsedHeaders)) {
        extraHeaders = parsedHeaders;
      }
    } catch (err) {
      return {
        ok: false,
        source: 'invalid_headers_json',
        message: `Invalid giftCardHeadersJson: ${err.message}`
      };
    }
  }

  const method = ['GET', 'POST', 'PUT'].includes(String(cfg.giftCardMethod || 'POST').toUpperCase())
    ? String(cfg.giftCardMethod || 'POST').toUpperCase()
    : 'POST';

  const hasAuthHeader = Object.keys(extraHeaders).some((k) => k.toLowerCase() === 'authorization');
  const headers = {
    Accept: 'application/json, text/plain, */*',
    ...(method !== 'GET' ? { 'Content-Type': 'application/json' } : {}),
    ...(!hasAuthHeader && sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
    ...extraHeaders
  };

  const payload = {
    action: act,
    ...(code ? { cardNumber: String(code).replace(/\s+/g, ''), voucherCode: String(code).replace(/\s+/g, '') } : {}),
    ...(pin ? { pin: String(pin).trim() } : {}),
    ...(amount !== undefined && amount !== null && Number.isFinite(Number(amount)) ? { amount: Number(amount) } : {}),
    ...(cartId ? { cartId: String(cartId) } : {}),
    ...(storeId ? { storeId: String(storeId) } : {}),
    ...(orderId ? { orderId: String(orderId) } : {})
  };

  if (method === 'GET') {
    for (const [k, v] of Object.entries(payload)) {
      if (k !== 'action' && v !== undefined && v !== null && v !== '') {
        parsedUrl.searchParams.set(k, String(v));
      }
    }
  }

  const toFiniteNumber = (val) => {
    if (val === undefined || val === null || val === '') return null;
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string') {
      const cleaned = val.replace(/[₹,\s]/g, '');
      if (cleaned !== '' && Number.isFinite(Number(cleaned))) return Number(cleaned);
    }
    return null;
  };

  try {
    const res = await proxiedFetch(
      parsedUrl.toString(),
      {
        method,
        headers,
        body: method === 'GET' ? undefined : JSON.stringify(payload)
      },
      { userId, endpoint: `adapter:giftcard-${act}` }
    );
    if (res.status === 403) {
      return {
        ok: false,
        source: 'cloudfront_blocked',
        status: 403,
        message: 'CloudFront HTTP 403 on gift card endpoint. Configure an Indian egress proxy URL in Proxy & MCP Lab.'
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

    const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
    const rawText = res.text() || '';
    const looksHtml = contentType.includes('text/html') || /^\s*<!doctype html|<html/i.test(rawText);
    if (looksHtml) {
      return {
        ok: false,
        status: res.status,
        source: 'html_page_not_api',
        url: parsedUrl.toString(),
        message:
          act === 'balance'
            ? 'This URL returned an HTML web page (e.g. Domino\'s public balance enquiry page), not a JSON REST API. Open it directly in your browser to check balance, or paste the XHR/JSON endpoint URL from DevTools/HAR.'
            : 'This URL returned an HTML page instead of a JSON REST API response. Paste the exact JSON apply endpoint URL + headers from a sanitized HAR.'
      };
    }

    let json = null;
    try {
      json = JSON.parse(rawText);
    } catch {
      return {
        ok: false,
        status: res.status,
        source: 'non_json_response',
        message: `Gift card endpoint returned HTTP ${res.status} with non-JSON body.`,
        data: { rawPreview: rawText.slice(0, 400) }
      };
    }

    const explicitFail =
      json?.ok === false ||
      json?.success === false ||
      ['error', 'fail', 'failed', 'invalid'].includes(String(json?.status || '').toLowerCase()) ||
      Boolean(json?.error && typeof json.error === 'string');

    const ok = res.ok && !explicitFail;
    const rawBalance =
      act === 'balance'
        ? toFiniteNumber(
            deepFindValue(json, ['availableBalance', 'cardBalance', 'remainingBalance', 'giftCardBalance', 'balance', 'amount'], 4)
          )
        : null;
    const rawApplied =
      act === 'apply'
        ? toFiniteNumber(
            deepFindValue(json, ['appliedAmount', 'giftCardAmount', 'voucherDiscount', 'discountAmount', 'discount', 'amountApplied'], 4)
          )
        : null;
    const rawRemaining =
      act === 'apply'
        ? toFiniteNumber(
            deepFindValue(json, ['remainingAmount', 'payableAmount', 'grandTotal', 'balancePayable', 'netPayable'], 4)
          )
        : null;

    const apiMsg = extractReadableText(json);
    return {
      ok,
      status: res.status,
      source: 'live_adapter',
      method,
      endpoint: `${parsedUrl.origin}${parsedUrl.pathname}`,
      ...(rawBalance !== null ? { parsedBalance: rawBalance } : {}),
      ...(rawApplied !== null ? { appliedAmount: rawApplied } : {}),
      ...(rawRemaining !== null ? { remainingAmount: rawRemaining } : {}),
      message:
        apiMsg ||
        (ok
          ? act === 'balance'
            ? rawBalance !== null
              ? `Live balance fetched: ₹${rawBalance}`
              : 'Gift card balance endpoint responded (check raw JSON for balance key).'
            : `Gift card ${act} succeeded.`
          : `Gift card endpoint returned HTTP ${res.status}.`),
      data: maskSensitive(json)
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
  account.cartId = '';
  account.selectedStore = null;
  account.selectedAddress = null;
  account.lastRefreshedAt = null;
  account.status = 'logged_out';
  account.otpPending = false;
  account.runtimeOpen = false;
  account.lastError = '';
  store.save();
  purgeSessionRuntimeCaches(account.id, account.label);
  return { ok: true, cleared: true, remoteCalled: Boolean(cfg.logoutUrl) };
}

export { MCP_TOOLS_SPEC };
