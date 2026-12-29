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

  const normalizeImg = (raw) => {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (s.startsWith('//')) return `https:${s}`;
    if (s.startsWith('/')) return `https://cdn.jflimages.co.in${s}`;
    return s;
  };

  const queue = [];
  for (const item of menu.items) {
    if (overrides[item.skuId]) {
      item.image = overrides[item.skuId];
      continue;
    }
    const rawUrl = normalizeImg(item.rawImageUrl);
    if (!rawUrl || !isAllowedImageUrl(rawUrl)) continue;
    const safeSku = String(item.skuId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
    const existing = ['jpg', 'png', 'webp', 'gif']
      .map((ext) => path.join(CATALOG_IMG_DIR, `${safeSku}.${ext}`))
      .find((fp) => fs.existsSync(fp));
    if (existing) {
      item.image = `/catalog-images/${path.basename(existing)}`;
      continue;
    }
    if (queue.length < 120) queue.push({ item, rawUrl, safeSku });
  }

  let cursor = 0;
  const workers = Array.from({ length: Math.min(6, queue.length) }, async () => {
    while (cursor < queue.length) {
      const task = queue[cursor++];
      if (!task) break;
      try {
        const resp = await proxiedFetch(
          task.rawUrl,
          {
            method: 'GET',
            headers: {
              Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
              Referer: 'https://pizzaonline.dominos.co.in/',
              'User-Agent': 's-dominos-ordering/1.2'
            }
          },
          { userId, endpoint: `image-capture:${task.safeSku}`, timeoutMs: 10_000, skipUserLimit: true }
        );
        const ct = resp.headers.get('content-type') || '';
        if (resp.ok && ct.startsWith('image/') && resp.buffer.byteLength <= 5 * 1024 * 1024) {
          const ext = mimeToExt(ct);
          const filename = `${task.safeSku}.${ext}`;
          fs.writeFileSync(path.join(CATALOG_IMG_DIR, filename), resp.buffer);
          task.item.image = `/catalog-images/${filename}`;
          task.item.imageCaptured = true;
          capturedCount += 1;
        }
      } catch {
        // Keep proxied image URL if local capture fails
      }
    }
  });
  await Promise.all(workers);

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
    err.code = isMcpTransportSessionError(msg)
      ? 'MCP_SESSION_STALE'
      : /sessiontoken|otp\s*session\s*required|unauthoriz|token\s*expired|401/i.test(msg)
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
  if (!obj || typeof obj !== 'object' || maxDepth < 0) return undefined;
  for (const k of candidateKeys) {
    if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
  }
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const found = deepFindValue(val, candidateKeys, maxDepth - 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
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

  // First check if Domino's returned an auth/error/parameter message instead of a store lookup result
  const explicitErr =
    raw?.ok === false ||
    raw?.success === false ||
    Boolean(raw?.error) ||
    ['error', 'fail', 'failed', 'unauthorized'].includes(String(raw?.status || '').toLowerCase());
  const authText = /\b(session\s*token|login\s*required|unauthoriz|not\s*logged\s*in|authenticate|expired|invalid\s*session|missing\s*token)\b/i.test(text);

  if (authText) {
    return { kind: 'session_required', message: text || "Domino's MCP requires an OTP-verified session token to look up stores." };
  }
  if (explicitErr && !deepFindValue(raw, ['storeId', 'storeCode', 'store_id', 'store_code'], 7)) {
    return { kind: 'error', message: text || 'Domino\'s store lookup returned an error.' };
  }

  // Extract store object strictly from THIS location's live response (never stale session.selectedStore!)
  const storeObj =
    raw.store ||
    raw.selectedStore ||
    raw.storeDetails ||
    raw.nearestStore ||
    raw.deliveryStore ||
    raw.response?.store ||
    raw.response?.selectedStore ||
    raw.data?.store ||
    raw.data?.selectedStore ||
    raw.response ||
    raw.data ||
    raw;

  let storeId = deepFindValue(storeObj, ['storeId', 'storeCode', 'store_id', 'store_code', 'outletId', 'branchId'], 7);
  if (!storeId && storeObj !== raw) {
    storeId = deepFindValue(raw, ['storeId', 'storeCode', 'store_id', 'store_code', 'outletId', 'branchId'], 7);
  }
  if (!storeId && storeObj?.id && (storeObj?.storeName || storeObj?.address || storeObj?.city || storeObj?.etaMinutes || storeObj?.isOpen !== undefined)) {
    storeId = storeObj.id;
  }
  if (!storeId && typeof text === 'string' && text) {
    const m = text.match(/\bstore(?:\s*(?:id|code|no|number))?\s*[:#-]?\s*([A-Z0-9]{4,8})\b/i);
    if (m && !/^(is|at|for|not|the|with|from|none)$/i.test(m[1])) storeId = m[1];
  }

  const predictions = Array.isArray(raw.predictions)
    ? raw.predictions
    : Array.isArray(raw.data?.predictions)
    ? raw.data.predictions
    : Array.isArray(raw.response?.predictions)
    ? raw.response.predictions
    : [];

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
  const hasGeoCoords = geo?.lat !== null && geo?.lat !== undefined && geo?.lng !== null && geo?.lng !== undefined && Number.isFinite(Number(geo.lat)) && Number.isFinite(Number(geo.lng));
  const geoKey = hasGeoCoords ? `geo_${Number(geo.lat).toFixed(3)}_${Number(geo.lng).toFixed(3)}` : '';
  const cacheKey =
    cleanStoreId ||
    geoKey ||
    (geo?.pincode ? `pin_${String(geo.pincode).replace(/\D/g, '').slice(0, 6)}` : 'live_store');
  const resolvedName = String(
    deepFindValue(storeObj, ['storeName', 'outletName', 'branchName', 'name']) ||
      (deliverable
        ? cleanStoreId
          ? `Domino's Store ${cleanStoreId}`
          : `Domino's Delivery${geo?.city || geo?.name ? ` (${geo.city || geo.name})` : ''}`
        : 'No nearby store')
  );

  return {
    kind: 'store',
    store: {
      storeId: cleanStoreId,
      cacheKey,
      name: resolvedName,
      city: String(deepFindValue(storeObj, ['city', 'storeCity']) || geo?.city || ''),
      pincode: String(deepFindValue(storeObj, ['pincode', 'postalCode', 'zip']) || geo?.pincode || ''),
      address: String(deepFindValue(storeObj, ['address', 'storeAddress', 'formattedAddress']) || geo?.displayName || ''),
      lat: geo?.lat !== null && geo?.lat !== undefined ? Number(geo.lat) : (Number(deepFindValue(storeObj, ['latitude', 'lat'])) || null),
      lng: geo?.lng !== null && geo?.lng !== undefined ? Number(geo.lng) : (Number(deepFindValue(storeObj, ['longitude', 'lng', 'lon'])) || null),
      isOpen: deepFindValue(storeObj, ['isOpen', 'open']) !== false,
      deliverable,
      actionsReady,
      etaMinutes: Number(deepFindValue(storeObj, ['etaMinutes', 'deliveryEta', 'eta'])) || null,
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
    closeMcpTransportSession();
    await ensureMcpInitialized({ userId });
    const toolsResp = await mcpJsonRpc('tools/list', {}, { userId });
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

function unwrapToolPayload(result) {
  if (!result) return null;
  if (result.structuredContent) return result.structuredContent;
  if (Array.isArray(result.content)) {
    const textParts = result.content.filter((c) => c.type === 'text' && c.text).map((c) => c.text);
    for (const part of textParts) {
      try {
        return JSON.parse(part);
      } catch {
        // continue checking other blocks
      }
    }
    if (textParts.length) return { text: textParts.join('\n') };
  }
  return result;
}

const MCP_TRANSPORT_ERR_RE = /mcp-session-id|unknown\s*session|session\s*not\s*found|no\s*session\s*found|invalid\s*session\s*id|transport\s*session|session\s*does\s*not\s*exist/i;
const SESSION_AUTH_ERR_MSG_RE = /otp\s*session\s*required|session\s*(expired|required|missing)|token\s*(expired|invalid|required)|invalid\s*session\s*token|re-?login|unauthoriz|please\s*login|auth(?:entication)?\s*required|login\s*required/i;
const SESSION_AUTH_ERR_CODE_RE = /^(SESSION_EXPIRED|SESSION_REQUIRED|OTP_REQUIRED|OTP_SESSION_REQUIRED|TOKEN_EXPIRED|AUTH_EXPIRED|AUTH_REQUIRED|UNAUTHORIZED|401)$/i;

export function isMcpTransportSessionError(payload) {
  if (!payload) return false;
  const msg = typeof payload === 'string' ? payload : String(payload.error || payload.message || payload.text || '');
  return MCP_TRANSPORT_ERR_RE.test(msg);
}

export function isSessionAuthError(payload) {
  if (!payload) return false;
  if (typeof payload === 'string') {
    if (MCP_TRANSPORT_ERR_RE.test(payload)) return false;
    return SESSION_AUTH_ERR_MSG_RE.test(payload);
  }
  if (typeof payload !== 'object') return false;
  const msg = String(payload.error || payload.message || payload.text || '');
  const code = String(payload.code || '');
  if (MCP_TRANSPORT_ERR_RE.test(msg)) return false;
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
    : isSessionAuthError(payload) || SESSION_AUTH_ERR_MSG_RE.test(msg)
    ? 'SESSION_EXPIRED'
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
  if (direct && (typeof direct === 'string' || typeof direct === 'number')) return String(direct).trim();
  for (const containerKey of ['cart', 'activeCart', 'shoppingCart', 'currentCart']) {
    const c = deepFindValue(payload, [containerKey]);
    if (c && typeof c === 'object' && !Array.isArray(c)) {
      const nestedId = c.cartId || c.cart_id || c.cartID || c.id;
      if (nestedId && (typeof nestedId === 'string' || typeof nestedId === 'number')) return String(nestedId).trim();
    }
  }
  return '';
}

function captureSessionContext(account, payload, meta = {}) {
  if (!account || !payload || typeof payload !== 'object') return;
  if (account.id && !store.state.accounts.some((a) => a.id === account.id)) return;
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
  await ensureMcpInitialized(meta);
  if (!liveToolsList.length && !meta._skipSchemaRefresh) {
    await fetchAndCacheLiveTools(meta);
  }
  const rawWithSession = { ...args };
  if (account?.sessionToken && toolName !== 'manage-auth-otp') {
    rawWithSession.sessionToken = account.sessionToken;
  }
  if (
    account?.cartId &&
    toolName !== 'manage-auth-otp' &&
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
      meta
    );
    const unwrapped = unwrapToolPayload(result);
    captureSessionContext(account, unwrapped, meta);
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
    // Auto-recover ONCE if Domino's invalidated the transport Mcp-Session-Id (never kills user's OTP sessionToken!)
    if ((err.code === 'MCP_SESSION_STALE' || isMcpTransportSessionError(err.message)) && !meta._retriedStaleSession) {
      closeMcpTransportSession();
      return await callDominosTool(toolName, args, account, { ...meta, _retriedStaleSession: true });
    }
    if (
      err.code === 'SESSION_EXPIRED' &&
      account?.sessionToken &&
      toolName !== 'refresh-auth-token' &&
      !meta._retriedRefresh &&
      !meta.skipAutoExpire
    ) {
      let explicitAuthRejected = false;
      try {
        const refreshArgs = adaptArgsToSchema('refresh-auth-token', { sessionToken: account.sessionToken });
        const refreshed = await mcpJsonRpc(
          'tools/call',
          { name: 'refresh-auth-token', arguments: refreshArgs },
          meta
        );
        assertToolNotError(refreshed.result, 'refresh-auth-token');
        const rData = unwrapToolPayload(refreshed.result);
        if (isMcpTransportSessionError(rData)) {
          closeMcpTransportSession();
          throw Object.assign(new Error('MCP transport reset during refresh.'), { code: 'MCP_SESSION_STALE' });
        }
        if (isSessionAuthError(rData)) {
          explicitAuthRejected = true;
          throw new Error(String(rData?.error || rData?.message || 'Refresh rejected: OTP session expired.'));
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
          account.sessionToken = newTok.trim();
          account.lastRefreshedAt = new Date().toISOString();
          account.status = 'active';
          account.lastError = '';
          store.saveSoon();
          const retrySource = { ...args, sessionToken: account.sessionToken };
          if (account.cartId && retrySource.cartId === undefined && (schemaAcceptsCartId(toolName) || meta._forceCartId)) {
            retrySource.cartId = account.cartId;
          }
          const retryArgs = adaptArgsToSchema(toolName, retrySource);
          const retry = await mcpJsonRpc('tools/call', { name: toolName, arguments: retryArgs }, meta);
          const retryData = unwrapToolPayload(retry.result);
          captureSessionContext(account, retryData, meta);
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

// ---------- Multi-User Round-Robin Session Router & Location Coalescing ----------
const menuLeaseCounts = new Map();
const menuLastUsedAt = new Map();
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
  return active.sort((a, b) => {
    const busyDiff = (menuLeaseCounts.get(a.id) || 0) - (menuLeaseCounts.get(b.id) || 0);
    if (busyDiff !== 0) return busyDiff;
    const cartDiff = Number(Boolean(b.cartId)) - Number(Boolean(a.cartId));
    if (cartDiff !== 0) return cartDiff;
    return (menuLastUsedAt.get(a.id) || 0) - (menuLastUsedAt.get(b.id) || 0);
  });
}

function getAnyActiveSession(excludeIds = new Set()) {
  return getActiveSessionsOrdered(excludeIds)[0] || null;
}

function acquireMenuSession(excludeIds = new Set()) {
  const acc = getAnyActiveSession(excludeIds);
  if (!acc) return null;
  menuLeaseCounts.set(acc.id, (menuLeaseCounts.get(acc.id) || 0) + 1);
  menuLastUsedAt.set(acc.id, Date.now());
  routerMetrics.lastAssignedLabel = acc.label || `Account ${String(acc.phone || '').slice(-4)}`;
  routerMetrics.lastAssignedAt = new Date().toISOString();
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
  return {
    strategy: 'least_busy_round_robin',
    activePoolSize: store.state.accounts.filter((a) => a.status === 'active' && a.sessionToken).length,
    busyLeases,
    cachedAreas: locationStoreCache.size,
    liveFetches: routerMetrics.liveFetches,
    cacheHits: routerMetrics.cacheHits,
    coalescedHits: routerMetrics.coalescedHits,
    failovers: routerMetrics.failovers,
    lastAssignedLabel: routerMetrics.lastAssignedLabel || null,
    lastAssignedAt: routerMetrics.lastAssignedAt || null
  };
}

export function purgeSessionRuntimeCaches(accountId = null, accountLabel = '') {
  if (accountId === null) {
    menuLeaseCounts.clear();
    menuLastUsedAt.clear();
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
  if (accountLabel && routerMetrics.lastAssignedLabel === accountLabel) {
    routerMetrics.lastAssignedLabel = '';
    routerMetrics.lastAssignedAt = null;
  }
  for (const [locKey, entry] of locationStoreCache.entries()) {
    const entryLabel = entry?.result?.assignedSessionLabel || '';
    const entryCacheKey = entry?.result?.store?.cacheKey || '';
    if (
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

/**
 * Safely attempts to obtain a REAL cartId from Domino's MCP tools for an authenticated session.
 * Zero fake/mock cart IDs are ever invented.
 */
async function obtainCartIdForSession(session, meta = {}) {
  const probeLog = [];
  if (!session || !session.sessionToken) {
    return { cartId: '', sessionExpired: true, sessionExpiredMessage: 'No active OTP-verified session.', probeLog: [{ tool: '(none)', ok: false, error: 'No active OTP-verified session' }] };
  }
  if (session.cartId) {
    return { cartId: String(session.cartId), sessionExpired: false, probeLog: [{ tool: 'cached', ok: true, cartIdFound: true }] };
  }

  const probeMeta = { ...meta, _skipSchemaRefresh: true, skipUserLimit: true };
  let discoveredStoreId = String(meta.storeId || deepFindValue(session.selectedStore, ['storeId', 'storeCode', 'store_id'], 4) || '').trim();
  let sessionExpired = false;
  let sessionExpiredMessage = '';

  const buildInitArgs = () => {
    const schema = liveToolsMap.get('initialize-shopping-cart')?.inputSchema;
    const rawProps = schema?.properties || {};
    const wrapperKey = ['request', 'input', 'payload', 'req', 'body'].find((k) => rawProps[k]?.type === 'object' && rawProps[k]?.properties);
    const targetProps = wrapperKey ? rawProps[wrapperKey].properties : rawProps;
    const args = {};
    const lat = meta.geo?.lat ?? deepFindValue(session.selectedStore, ['latitude', 'lat'], 4) ?? deepFindValue(session.selectedAddress, ['latitude', 'lat'], 4);
    const lng = meta.geo?.lng ?? deepFindValue(session.selectedStore, ['longitude', 'lng', 'lon'], 4) ?? deepFindValue(session.selectedAddress, ['longitude', 'lng', 'lon'], 4);
    if (lat !== undefined && lat !== null && String(lat).trim() !== '' && targetProps.latitude) args.latitude = String(lat);
    if (lng !== undefined && lng !== null && String(lng).trim() !== '' && targetProps.longitude) args.longitude = String(lng);
    if (discoveredStoreId && targetProps.storeId) args.storeId = String(discoveredStoreId);
    if (targetProps.cartItems) {
      args.cartItems = targetProps.cartItems?.properties?.cartItems ? { cartItems: [] } : [];
    }
    return args;
  };

  const runProbe = async (helperTool, helperArgs = {}) => {
    if (liveToolsList.length && !liveToolsMap.has(helperTool)) return { stopped: false };
    try {
      const resp = await callDominosTool(helperTool, helperArgs, session, probeMeta);
      const cid = extractCartIdFromPayload(resp.data);
      const foundSid = deepFindValue(resp.data, ['storeId', 'storeCode', 'store_id'], 3);
      if (foundSid && !discoveredStoreId) {
        discoveredStoreId = String(foundSid).trim();
        if (!session.selectedStore) {
          session.selectedStore = { storeId: discoveredStoreId };
          store.saveSoon();
        }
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
        ...(foundSid ? { storeIdFound: String(foundSid) } : {}),
        ...(inlineMsg && !cid ? { message: inlineMsg } : {})
      });
      return { stopped: Boolean(session.cartId) };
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

  // 1) Check existing cart first (triggers automatic refresh-auth-token if Domino's says Session expired!)
  if ((await runProbe('get-existing-cart', {})).stopped) {
    return { cartId: String(session.cartId || ''), sessionExpired, sessionExpiredMessage, probeLog };
  }
  // 2) Check saved addresses (also catches session expiry immediately & revives token via refresh-auth-token)
  if ((await runProbe('get-saved-addresses', {})).stopped) {
    return { cartId: String(session.cartId || ''), sessionExpired, sessionExpiredMessage, probeLog };
  }
  // 3) Call get-combos to discover the real storeId if unknown
  if ((await runProbe('get-combos', {})).stopped) {
    return { cartId: String(session.cartId || ''), sessionExpired, sessionExpiredMessage, probeLog };
  }
  // 4) Initialize a brand-new real cart using exact Domino's nested schema: { storeId, latitude, longitude, cartItems: { cartItems: [] } }
  const initArgs = buildInitArgs();
  if (initArgs.storeId && initArgs.latitude && initArgs.longitude) {
    const preLen = probeLog.length;
    const initRes = await runProbe('initialize-shopping-cart', initArgs);
    if (initRes.stopped) {
      return { cartId: String(session.cartId || ''), sessionExpired, sessionExpiredMessage, probeLog };
    }
    const lastEntry = probeLog[preLen];
    if (lastEntry && !lastEntry.cartIdFound && /empty|at least one|item.*required|cartItems/i.test(String(lastEntry.message || lastEntry.error || ''))) {
      lastEntry.requiresRealItem = true;
    }
  } else {
    probeLog.push({
      tool: 'initialize-shopping-cart',
      ok: false,
      skipped: true,
      error: `Missing required init fields (storeId=${Boolean(initArgs.storeId)}, lat=${Boolean(initArgs.latitude)}, lng=${Boolean(initArgs.longitude)})`
    });
  }
  // 5) Read-only fallbacks with required params
  for (const [tName, tArgs] of [
    ['get-bestsellers', { type: 'BESTSELLER' }],
    ['get-recent-orders-for-reorder', {}],
    ['get-wallet-and-loyalty-balance', {}]
  ]) {
    if ((await runProbe(tName, tArgs)).stopped) break;
  }
  return { cartId: String(session.cartId || ''), sessionExpired, sessionExpiredMessage, probeLog };
}

/**
 * 100% REAL location & Domino's store resolution with multi-user round-robin session leasing,
 * ~110m GPS-grid request coalescing, TTL caching, and automatic session failover.
 * Zero mock stores or mock coordinates anywhere.
 */
export async function resolveStoreLive({ searchQuery, lat, lng, placeId, forceRefresh = false }, userId = 'guest') {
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
    const err = new Error('Please share your GPS coordinates to detect your nearest Domino\'s store.');
    err.code = 'LOCATION_REQUIRED';
    err.status = 400;
    throw err;
  }

  const hasRealCoords = geo && geo.lat !== null && geo.lng !== null && Number.isFinite(Number(geo.lat)) && Number.isFinite(Number(geo.lng));
  const locKey = hasRealCoords
    ? `${Number(geo.lat).toFixed(3)}:${Number(geo.lng).toFixed(3)}`
    : placeId
    ? `p:${placeId}`
    : `q:${String(searchQuery || '').trim().toLowerCase()}`;

  const ttlMs = (store.state.settings.menuTtlSeconds || 180) * 1000;
  const cachedLoc = locationStoreCache.get(locKey);
  if (!forceRefresh && cachedLoc && Date.now() - cachedLoc.at < ttlMs) {
    routerMetrics.cacheHits += 1;
    return { ...cachedLoc.result, fromCache: true };
  }

  if (inFlightLocationResolves.has(locKey)) {
    routerMetrics.coalescedHits += 1;
    return await inFlightLocationResolves.get(locKey);
  }

  const mcpArgs = placeId && !String(placeId).startsWith('osm:') && !String(placeId).startsWith('om:') && !String(placeId).startsWith('pin:')
    ? { placeId }
    : hasRealCoords
    ? { latitude: Number(geo.lat), longitude: Number(geo.lng) }
    : { searchQuery: geo?.pincode || geo?.name || searchQuery };

  const resolveJob = (async () => {
    const excludeIds = new Set();
    const maxAttempts = Math.max(1, Math.min(3, getActiveSessionsOrdered().length || 1));
    let lastErr = null;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const session = acquireMenuSession(excludeIds);
      if (session) excludeIds.add(session.id);
      let cartProbeLog = [];
      const decorateError = (err, respData = null, argsSent = null) => {
        err.geo = geo;
        if (respData !== null) err.rawData = respData;
        if (argsSent !== null) err.argsSent = argsSent;
        err.toolSchemaInfo = err.toolSchemaInfo || getToolDebugInfo('resolve-delivery-store');
        err.hasActiveSession = Boolean(session);
        err.assignedAccount = session ? session.label : null;
        err.cartProbeLog = cartProbeLog;
        err.toolNames = liveToolsList.map((t) => t.name);
        return err;
      };

      try {
        routerMetrics.liveFetches += 1;
        let resp = await callDominosTool('resolve-delivery-store', mcpArgs, session, { userId, highLoadBoost: true, skipStoreCapture: true });
        let inlineErr = resp.data && typeof resp.data === 'object' ? String(resp.data.error || resp.data.message || '') : '';
        if (/cartid.*required/i.test(inlineErr) && session) {
          const discovered = await obtainCartIdForSession(session, { userId, highLoadBoost: true, geo, skipStoreCapture: true });
          cartProbeLog = discovered.probeLog;
          if (discovered.sessionExpired) {
            const expErr = new Error(discovered.sessionExpiredMessage || 'Domino\'s session expired. Re-verify OTP in Admin → Sessions & Live OTP.');
            expErr.code = 'SESSION_EXPIRED';
            expErr.status = 401;
            throw decorateError(expErr, resp.data, resp.argsSent);
          }
          if (discovered.cartId) {
            resp = await callDominosTool(
              'resolve-delivery-store',
              { ...mcpArgs, cartId: discovered.cartId },
              session,
              { userId, highLoadBoost: true, _forceCartId: true }
            );
            inlineErr = resp.data && typeof resp.data === 'object' ? String(resp.data.error || resp.data.message || '') : '';
          }
        }

        const parsed = extractStoreFromPayload(resp.data, geo, session);
        if (parsed.kind === 'session_required') {
          const err = new Error(parsed.message);
          err.code = 'SESSION_REQUIRED';
          err.status = 401;
          throw decorateError(err, resp.data, resp.argsSent);
        }
        if (parsed.kind === 'error') {
          if (/cartid.*required/i.test(parsed.message || inlineErr)) {
            const err = new Error(
              !session
                ? 'Live store check needs an active Domino\'s session first. Please check back shortly or sign in as Admin to verify a mobile OTP.'
                : 'Domino\'s required a cartId for store lookup, and none of the session tools returned one yet. Open Admin → Proxy & MCP Lab (or Copy JSON) to inspect the live schema.'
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

        if (parsed.store?.deliverable && !parsed.store.storeId && session) {
          try {
            const cResp = await callDominosTool('get-combos', {}, session, { userId, skipUserLimit: true, skipStoreCapture: true });
            const sid = deepFindValue(cResp.data, ['storeId', 'storeCode', 'store_id', 'store_code'], 4);
            if (sid && (typeof sid === 'string' || typeof sid === 'number')) {
              parsed.store.storeId = String(sid).trim();
              parsed.store.cacheKey = parsed.store.storeId;
              if (!parsed.store.name || parsed.store.name.startsWith("Domino's Delivery")) {
                parsed.store.name = `Domino's Store ${parsed.store.storeId}`;
              }
            }
          } catch {
            // syncLiveMenuForStore also runs Step 0 recovery if needed
          }
        }

        const out = { source: 'live_mcp', geo, store: parsed.store, assignedSessionLabel: session?.label || null };
        if (parsed.store?.storeId || !parsed.store?.deliverable) {
          locationStoreCache.set(locKey, { at: Date.now(), result: out });
        }
        if (locationStoreCache.size > 200) {
          const oldestKey = locationStoreCache.keys().next().value;
          locationStoreCache.delete(oldestKey);
        }
        return out;
      } catch (err) {
        if (/cartid.*required/i.test(err.message || '') && session && !err._retriedCartId && err.code !== 'CART_ID_REQUIRED') {
          const discovered = await obtainCartIdForSession(session, { userId, highLoadBoost: true, geo });
          cartProbeLog = discovered.probeLog;
          if (discovered.sessionExpired) {
            const expErr = new Error(discovered.sessionExpiredMessage || 'Domino\'s session expired. Re-verify OTP in Admin → Sessions & Live OTP.');
            expErr.code = 'SESSION_EXPIRED';
            expErr.status = 401;
            err = decorateError(expErr, err.data || null, err.argsSent || null);
          } else if (discovered.cartId) {
            try {
              const retry = await callDominosTool(
                'resolve-delivery-store',
                { ...mcpArgs, cartId: discovered.cartId },
                session,
                { userId, highLoadBoost: true, _forceCartId: true }
              );
              const parsedRetry = extractStoreFromPayload(retry.data, geo, session);
              if (parsedRetry.kind === 'store') {
                const out = { source: 'live_mcp', geo, store: parsedRetry.store, assignedSessionLabel: session?.label || null };
                locationStoreCache.set(locKey, { at: Date.now(), result: out });
                return out;
              }
              if (parsedRetry.kind === 'error') {
                const e2 = new Error(parsedRetry.message);
                e2.code = /cartid.*required/i.test(parsedRetry.message) ? 'CART_ID_REQUIRED' : 'TOOL_ERROR';
                e2.status = 400;
                throw decorateError(e2, retry.data, retry.argsSent);
              }
            } catch (retryErr) {
              retryErr._retriedCartId = true;
              err = retryErr;
            }
          } else {
            const eMissing = new Error(
              'Domino\'s required a cartId for store lookup, and none of the session tools returned one yet. Open Admin → Proxy & MCP Lab (or Copy JSON) to inspect the live schema.'
            );
            eMissing.code = 'CART_ID_REQUIRED';
            eMissing.status = 400;
            err = decorateError(eMissing, err.data || null, err.argsSent || null);
          }
        }
        decorateError(err);
        if (!session && (err.code === 'MCP_RPC_ERROR' || /sessionToken|unauthoriz|login|cartid.*required/i.test(err.message || ''))) {
          err.code = 'SESSION_REQUIRED';
          err.status = 401;
          err.message = 'Live store check needs an active Domino\'s session first. Add one in Admin Panel → Sessions & Live OTP.';
        }
        lastErr = err;
        const canFailover =
          attempt + 1 < maxAttempts &&
          ['SESSION_EXPIRED', 'SESSION_REQUIRED', 'CART_ID_REQUIRED'].includes(err.code) &&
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

export async function syncLiveMenuForStore(storeInfo, { forceRefresh = false, userId = 'guest' } = {}) {
  if (!storeInfo) throw new Error('Valid live Domino\'s store info is required to sync menu.');
  const reqSid = String(storeInfo?.storeId || '').trim();
  const hasCoords = storeInfo?.lat !== null && storeInfo?.lat !== undefined && storeInfo?.lng !== null && storeInfo?.lng !== undefined && Number.isFinite(Number(storeInfo.lat)) && Number.isFinite(Number(storeInfo.lng));
  const geoKey = hasCoords ? `geo_${Number(storeInfo.lat).toFixed(3)}_${Number(storeInfo.lng).toFixed(3)}` : '';
  const key = reqSid || storeInfo?.cacheKey || geoKey || (storeInfo?.pincode ? `pin_${String(storeInfo.pincode).replace(/\D/g, '').slice(0, 6)}` : 'live_store');

  const cached = store.state.menuCache[key];
  const ttlMs = (store.state.settings.menuTtlSeconds || 180) * 1000;
  const cachedStoreMatches =
    cached &&
    (!reqSid || String(cached.store?.storeId || '') === reqSid) &&
    (reqSid || !hasCoords || !cached.store?.lat || (Math.abs(Number(cached.store.lat) - Number(storeInfo.lat)) < 0.015 && Math.abs(Number(cached.store.lng) - Number(storeInfo.lng)) < 0.015));

  if (!forceRefresh && cachedStoreMatches && cached.items?.length && Date.now() - Date.parse(cached.syncedAt) < ttlMs) {
    return { ...cached, fromCache: true };
  }

  // Coalesce concurrent requests for the SAME store only (different stores run independently in parallel!)
  if (inFlightMenuSync.has(key)) {
    return await inFlightMenuSync.get(key);
  }

  const job = (async () => {
    const session = acquireMenuSession();
    try {
      const prevPrices = new Map((cachedStoreMatches ? cached?.items || [] : []).map((i) => [i.skuId, i.basePrice]));
    const allProducts = [];
    const attempts = [];
    const sampleKeys = {};
    let menuError = null;
    let page = 1;
    const maxPages = 8;

    const enrichStoreFromPayload = (data) => {
      if (!data || typeof data !== 'object') return;
      if (!storeInfo.storeId) {
        const sid = deepFindValue(data, ['storeId', 'storeCode', 'store_id', 'store_code'], 4);
        if (sid && (typeof sid === 'string' || typeof sid === 'number')) {
          storeInfo.storeId = String(sid);
        }
      }
      if (!storeInfo.name || storeInfo.name.startsWith("Domino's Delivery") || storeInfo.name.startsWith("Domino's Store")) {
        const sName = deepFindValue(data, ['storeName', 'outletName', 'branchName'], 4);
        if (sName && typeof sName === 'string') storeInfo.name = sName;
      }
    };

    const isRateLimitErr = (err) =>
      Boolean(err && (err.code === 'RATE_LIMITED' || err.status === 429 || /rate limit|429/i.test(String(err.message || ''))));

    let hitRateLimit = false;

    const buildBaseStoreArgs = () => {
      const base = {};
      const hasOwnCoords = storeInfo?.lat !== null && storeInfo?.lat !== undefined && storeInfo?.lng !== null && storeInfo?.lng !== undefined;
      const sid = storeInfo?.storeId || (!hasOwnCoords ? deepFindValue(session?.selectedStore, ['storeId', 'storeCode', 'store_id', 'store_code'], 4) : '') || '';
      const lat = storeInfo?.lat ?? deepFindValue(session?.selectedStore, ['latitude', 'lat'], 4) ?? deepFindValue(session?.selectedAddress, ['latitude', 'lat'], 4) ?? null;
      const lng = storeInfo?.lng ?? deepFindValue(session?.selectedStore, ['longitude', 'lng', 'lon'], 4) ?? deepFindValue(session?.selectedAddress, ['longitude', 'lng', 'lon'], 4) ?? null;
      if (sid) base.storeId = String(sid);
      if (lat !== null && lat !== undefined && String(lat).trim() !== '') base.latitude = String(lat);
      if (lng !== null && lng !== undefined && String(lng).trim() !== '') base.longitude = String(lng);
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
      // Always inject required storeId/latitude/longitude when schema defines them (or before schema loads)
      for (const [k, v] of Object.entries(baseArgs)) {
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

      try {
        const res = await callDominosTool(toolName, mergedArgs, session, metaOpts);
        const inlineErr = extractInlineErr(res.data);
        if (/cartid.*required/i.test(inlineErr) && session) {
          const discovered = await obtainCartIdForSession(session, metaOpts);
          if (discovered.cartId) {
            const retry = await callDominosTool(toolName, { ...mergedArgs, cartId: discovered.cartId }, session, { ...metaOpts, _forceCartId: true });
            const retryErr = extractInlineErr(retry.data);
            if (retryErr) retry.inlineError = retryErr;
            enrichStoreFromPayload(retry.data);
            return retry;
          }
        }
        if (inlineErr) res.inlineError = inlineErr;
        enrichStoreFromPayload(res.data);
        return res;
      } catch (err) {
        if (isRateLimitErr(err)) hitRateLimit = true;
        if (/cartid.*required/i.test(err.message || '') && session && !isRateLimitErr(err)) {
          const discovered = await obtainCartIdForSession(session, metaOpts);
          if (discovered.cartId) {
            const retry = await callDominosTool(toolName, { ...mergedArgs, cartId: discovered.cartId }, session, { ...metaOpts, _forceCartId: true });
            const retryErr = extractInlineErr(retry.data);
            if (retryErr) retry.inlineError = retryErr;
            enrichStoreFromPayload(retry.data);
            return retry;
          }
        }
        throw err;
      }
    };
    const callBrowseSafe = (browseArgs) => callMenuToolSafe('browse-menu', browseArgs);

    const KNOWN_CAT_NAV_ID_RE = /^(BESTSELLERS?|VEG_PIZZAS?|NON_VEG_PIZZAS?|GARLIC_BREADS?_SIDES|GARLIC_BREADS?_DIPS|GARLIC_BREADS?|TACOS?_PARCELS?|BEVERAGES?_DESSERTS|BEVERAGES?|DESSERTS?|SIDES|SEE_MORE|SHOW_ALL|MORE|VIEW_ALL|COMBOS?|PIZZA_MANIA|MEALS|PASTA|BURGERS|CHICKEN|WINGS|DIPS|CRUSTS|OFFERS|DEALS|VALUE_MEALS|FEASTS|LUNCH|NEW_LAUNCHES?)$/i;
    const SEE_MORE_CAT_RE = /^(SEE_MORE|SHOW_ALL|MORE|VIEW_ALL)$/i;
    const CAT_CARD_KEYS = new Set([
      'id', 'name', 'title', 'displayName', 'image', 'imageUrl', 'image_url', 'count', 'slug', 'param',
      'categoryId', 'curatedCategoryId', 'category_id', 'categoryCode', 'type', 'nodeType', 'isCategory',
      '_catLabel', '_paramHint', 'sequence', 'sortOrder', 'order', 'description', 'subtitle'
    ]);

    const extractCategoryNavId = (x) => {
      if (!x || typeof x !== 'object') return '';
      return String(x.curatedCategoryId || x.categoryId || x.category_id || x.categoryCode || x.code || x.skuId || x.id || '').trim();
    };

    const hasDirectPrice = (x) => {
      if (!x || typeof x !== 'object') return false;
      const p = Number(
        x.price ?? x.sellingPrice ?? x.finalPrice ?? x.offerPrice ?? x.basePrice ??
        x.mrp ?? x.minPrice ?? x.startingPrice ?? x.comboPrice ?? x.discountedPrice ??
        x.pricing?.price ?? x.pricing?.finalPrice ?? x.amount ?? 0
      );
      if (Number.isFinite(p) && p > 0) return true;
      for (const k of ['sizes', 'skuSizes', 'variants', 'options']) {
        if (Array.isArray(x[k]) && x[k].some((s) => Number(s?.price ?? s?.sellingPrice ?? s?.finalPrice ?? s?.offerPrice ?? s?.mrp ?? s?.amount ?? 0) > 0)) {
          return true;
        }
      }
      return false;
    };

    const hasNestedProducts = (x) => {
      if (!x || typeof x !== 'object') return false;
      for (const k of ['products', 'curatedProducts', 'productsList', 'items', 'subCategories', 'comboProducts', 'bestsellerProducts']) {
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
      const name = String(x.name || x.title || x.displayName || '').trim();
      if (cid && KNOWN_CAT_NAV_ID_RE.test(cid)) return true;
      if (name && /^(show\s*all\s*categories|see\s*more|view\s*all|all\s*categories)$/i.test(name)) return true;
      // Domino's returns real numeric categories ("1", "2", "4", "20"...) and sub-categories ("GARLIC_BREADS_DIPS", "TACOS_PARCELS")
      // as minimal { id, name, image } objects with NO skuId/price/isVeg!
      const kindMeta = String(responseMeta?.kind || '').toUpperCase();
      if (cid && name && /CATEGOR/.test(kindMeta)) return true;
      const keys = Object.keys(x);
      if (
        cid && name &&
        !x.skuId && !x.sku_id && !x.isVeg && x.isVeg !== false && x.veg === undefined &&
        keys.length <= 7 && keys.every((k) => CAT_CARD_KEYS.has(k))
      ) {
        return true;
      }
      return false;
    };

    const tagCategoryLabel = (item, label) => {
      if (!item || typeof item !== 'object' || !label) return item;
      if (item.categoryName || item.category || item._catLabel) return item;
      return { ...item, _catLabel: label };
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

    const MAX_CAT_FETCHES = 45;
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

    // Step 0: Resolve real storeId BEFORE calling browse-menu (Domino's browse-menu strictly requires BOTH storeId & cartId!)
    let prefetchedComboRes = null;
    if (!storeInfo.storeId && session && !hitRateLimit) {
      if (!session.cartId) {
        try {
          const disc = await obtainCartIdForSession(session, { userId, skipStoreCapture: true, geo: storeInfo });
          if (disc.sessionExpired) {
            menuError = disc.sessionExpiredMessage || "Domino's session expired. Re-verify OTP in Admin → Sessions & Live OTP.";
          }
        } catch (discErr) {
          if (isRateLimitErr(discErr)) hitRateLimit = true;
        }
      }
      const hasCoordsNow =
        storeInfo?.lat !== null &&
        storeInfo?.lat !== undefined &&
        storeInfo?.lng !== null &&
        storeInfo?.lng !== undefined &&
        Number.isFinite(Number(storeInfo.lat)) &&
        Number.isFinite(Number(storeInfo.lng));
      if (!storeInfo.storeId && session.cartId && hasCoordsNow && !hitRateLimit) {
        try {
          const rStore = await callMenuToolSafe('resolve-delivery-store', {
            cartId: String(session.cartId),
            latitude: String(storeInfo.lat),
            longitude: String(storeInfo.lng)
          });
          attempts.push({ tool: 'resolve-delivery-store:pre', ok: !rStore.inlineError, storeIdFound: storeInfo.storeId || null, ...(rStore.inlineError ? { error: rStore.inlineError } : {}) });
        } catch (rsErr) {
          attempts.push({ tool: 'resolve-delivery-store:pre', ok: false, error: rsErr.message });
          if (isRateLimitErr(rsErr)) hitRateLimit = true;
        }
      }
      if (!storeInfo.storeId && !hitRateLimit) {
        try {
          prefetchedComboRes = await callMenuToolSafe('get-combos', {});
          if (prefetchedComboRes.data && typeof prefetchedComboRes.data === 'object') {
            sampleKeys.combos = Object.keys(prefetchedComboRes.data).slice(0, 15);
          }
          attempts.push({
            tool: 'get-combos:pre',
            ok: !prefetchedComboRes.inlineError,
            storeIdFound: storeInfo.storeId || null,
            ...(prefetchedComboRes.inlineError ? { error: prefetchedComboRes.inlineError } : {})
          });
        } catch (cPreErr) {
          attempts.push({ tool: 'get-combos:pre', ok: false, error: cPreErr.message });
          if (isRateLimitErr(cPreErr)) hitRateLimit = true;
        }
      }
      if (storeInfo.storeId) {
        storeInfo.cacheKey = String(storeInfo.storeId);
        if (!storeInfo.name || storeInfo.name.startsWith("Domino's Delivery")) {
          storeInfo.name = `Domino's Store ${storeInfo.storeId}`;
        }
      }
    }

    const browseReady = Boolean(buildBaseStoreArgs().storeId);
    if (!browseReady && !menuError) {
      menuError = 'Could not determine Domino\'s storeId for these coordinates yet (browse-menu requires both storeId and cartId). Verify an active OTP session or retry location.';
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
        if (res.inlineError && !list.length) {
          menuError = res.inlineError;
          attempts.push({ args: pageArgs, ok: false, error: res.inlineError });
          break;
        }
        attempts.push({ args: pageArgs, ok: true, count: list.length });
        if (!list.length) {
          const cats = Array.isArray(res.data?.categories)
            ? res.data.categories
            : Array.isArray(res.data?.curatedCategories)
            ? res.data.curatedCategories
            : Array.isArray(res.data?.data?.categories)
            ? res.data.data.categories
            : Array.isArray(res.data?.response?.categories)
            ? res.data.response.categories
            : [];
          if (page === 1 && cats.length) {
            await fetchCategoriesInParallel(cats, res.data);
          }
          break;
        }
        const catNavItems = page === 1 ? list.filter((x) => isCategoryNavObject(x, res.data) && !hasNestedProducts(x)) : [];
        const nonCatItems = list.filter((x) => !(isCategoryNavObject(x, res.data) && !hasNestedProducts(x)));
        if (page === 1 && catNavItems.length) {
          if (nonCatItems.length) allProducts.push(...nonCatItems);
          await fetchCategoriesInParallel(catNavItems, res.data);
          break;
        }
        allProducts.push(...list);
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
      const liveSummary = getBrowseSchemaSummary();
      const liveProps = Object.keys(liveSummary?.properties || {});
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
          if (fbRes.inlineError && !fbList.length) {
            if (!menuError) menuError = fbRes.inlineError;
            attempts.push({ args: fallbackArgs, ok: false, error: fbRes.inlineError });
            continue;
          }
          attempts.push({ args: fallbackArgs, ok: true, count: fbList.length });
          if (fbList.length) {
            const firstCats = fbList.filter((x) => isCategoryNavObject(x, fbRes.data) && !hasNestedProducts(x));
            const firstItems = fbList.filter((x) => !(isCategoryNavObject(x, fbRes.data) && !hasNestedProducts(x)));
            if (firstItems.length) allProducts.push(...firstItems);
            if (firstCats.length) await fetchCategoriesInParallel(firstCats, fbRes.data);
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
    if (prefetchedComboRes) {
      if (!prefetchedComboRes.inlineError) combos = extractList(prefetchedComboRes.data);
    } else if (!hitRateLimit) {
      try {
        const comboRes = await callMenuToolSafe('get-combos', {});
        if (comboRes.data && typeof comboRes.data === 'object') sampleKeys.combos = Object.keys(comboRes.data).slice(0, 15);
        if (comboRes.inlineError) attempts.push({ tool: 'get-combos', ok: false, error: comboRes.inlineError });
        else combos = extractList(comboRes.data);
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
        else bestsellers = extractList(bestRes.data);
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
              skuId: firstRawSample.skuId ?? firstRawSample.id ?? firstRawSample.code ?? null,
              name: firstRawSample.name ?? firstRawSample.title ?? null,
              price: firstRawSample.price ?? firstRawSample.sellingPrice ?? firstRawSample.basePrice ?? null,
              category: firstRawSample.categoryName ?? firstRawSample.category ?? firstRawSample._catLabel ?? null
            }
          }
        : null;

    const normalized = normalizeLiveMcpMenu({
      store: { ...storeInfo, cacheKey: key },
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
    normalized.menuDebug = {
      cacheKey: key,
      storeId: storeInfo.storeId || finalBase.storeId || '',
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
      browseSchema: getBrowseSchemaSummary(),
      sampleCategory,
      sampleItemKeys,
      sampleComboKeys: combos[0] && typeof combos[0] === 'object' ? Object.keys(combos[0]).slice(0, 20) : null,
      sampleKeys,
      attempts: attempts.slice(0, 40),
      toolNames: liveToolsList.map((t) => t.name),
      hasCartId: Boolean(session?.cartId)
    };

    await captureAndCacheMenuImages(normalized, userId);
    if (normalized.items.length > 0 || !cached?.items?.length) {
      store.state.menuCache[key] = normalized;
      if (storeInfo.storeId && storeInfo.storeId !== key) {
        store.state.menuCache[storeInfo.storeId] = normalized;
      }
      store.saveSoon();
    }
      return { ...normalized, fromCache: false };
    } finally {
      releaseMenuSession(session);
    }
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
