import net from 'node:net';
import { Agent, ProxyAgent, fetch as undiciFetch } from 'undici';
import { store } from './store.js';

const userBuckets = new Map();
const globalBucket = [];
const supportMsgBuckets = new Map();
const supportImgBuckets = new Map();

// High-speed keep-alive HTTP connection pools: Direct (no proxy) uses 64 sockets for zero-hop throughput; Proxy uses 32.
const directPool = new Agent({
  connections: 64,
  pipelining: 1,
  keepAliveTimeout: 35_000,
  keepAliveMaxTimeout: 90_000
});

let cachedAgentUrl = '';
let cachedProxyPool = null;

function createRouteBucket() {
  return {
    count: 0,
    successCount: 0,
    errorCount: 0,
    totalMs: 0,
    lastMs: null,
    minMs: null,
    maxMs: null,
    bytes: 0,
    inFlight: 0,
    consecutiveErrors: 0,
    lastErrorAt: null,
    lastErrorMsg: '',
    retryAfterUntil: 0,
    samples: [] // rolling last 40 latency readings (ms)
  };
}

const routeStats = {
  direct: createRouteBucket(),
  proxy: createRouteBucket()
};

function recordRouteStart(viaProxy) {
  const b = viaProxy ? routeStats.proxy : routeStats.direct;
  b.inFlight += 1;
}

function recordRouteEnd(viaProxy, latencyMs, { ok = true, bytes = 0, status = 200, errorMsg = '', retryAfterMs = 0 } = {}) {
  const b = viaProxy ? routeStats.proxy : routeStats.direct;
  b.inFlight = Math.max(0, b.inFlight - 1);
  b.count += 1;
  b.totalMs += latencyMs;
  b.lastMs = latencyMs;
  b.minMs = b.minMs === null ? latencyMs : Math.min(b.minMs, latencyMs);
  b.maxMs = b.maxMs === null ? latencyMs : Math.max(b.maxMs, latencyMs);
  b.bytes += bytes;
  b.samples.push(Math.max(1, Math.round(latencyMs)));
  if (b.samples.length > 40) b.samples.shift();

  if (ok && status < 429 && status < 500) {
    b.successCount += 1;
    b.consecutiveErrors = 0;
  } else {
    b.errorCount += 1;
    if (status === 429 || status >= 500 || status === 0) {
      b.consecutiveErrors += 1;
      b.lastErrorAt = new Date().toISOString();
      b.lastErrorMsg = errorMsg || `HTTP ${status}`;
    }
    if (retryAfterMs > 0) {
      b.retryAfterUntil = Math.max(b.retryAfterUntil, Date.now() + Math.min(60_000, retryAfterMs));
    }
  }
}

function summarizeBucket(b) {
  const sorted = [...b.samples].sort((x, y) => x - y);
  const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : null;
  const avgMs = b.count ? Math.round(b.totalMs / b.count) : null;
  const successRate = b.count ? Math.round((b.successCount / b.count) * 100) : null;
  const inCooldown = b.retryAfterUntil > Date.now();
  const circuitState = inCooldown || b.consecutiveErrors >= 5
    ? 'open'
    : b.consecutiveErrors >= 2 || (p95 !== null && p95 > 2800)
    ? 'degraded'
    : 'closed';
  return {
    count: b.count,
    successCount: b.successCount,
    errorCount: b.errorCount,
    avgMs,
    p95Ms: p95,
    minMs: b.minMs,
    maxMs: b.maxMs,
    lastMs: b.lastMs,
    bytes: b.bytes,
    inFlight: b.inFlight,
    successRate,
    consecutiveErrors: b.consecutiveErrors,
    lastErrorAt: b.lastErrorAt,
    lastErrorMsg: b.lastErrorMsg,
    circuitState,
    cooldownSec: inCooldown ? Math.ceil((b.retryAfterUntil - Date.now()) / 1000) : 0,
    samples: b.samples.slice(-24)
  };
}

export function resetSpeedTelemetry() {
  routeStats.direct = createRouteBucket();
  routeStats.proxy = createRouteBucket();
  return getSpeedTelemetry();
}

export function resetProxyAgent() {
  if (cachedProxyPool) {
    try { cachedProxyPool.close?.(); } catch {}
  }
  cachedProxyPool = null;
  cachedAgentUrl = '';
}

function pruneBucket(arr, windowMs) {
  const cutoff = Date.now() - windowMs;
  while (arr.length && arr[0] < cutoff) arr.shift();
}

export function maskProxyUrl(rawUrl) {
  if (!rawUrl) return '';
  try {
    const u = new URL(rawUrl);
    if (u.password) u.password = '****';
    if (u.username) u.username = u.username.slice(0, 2) + '**';
    return u.toString();
  } catch {
    return '***invalid-proxy-url***';
  }
}

export function getProxyDispatcher() {
  const { proxyEnabled, proxyUrl } = store.state.settings;
  if (!proxyEnabled || !proxyUrl || !proxyUrl.trim()) {
    return { dispatcher: directPool, viaProxy: false };
  }
  const trimmed = proxyUrl.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error('Only http:// or https:// proxy URLs are supported.');
    }
  } catch (err) {
    const e = new Error(`Invalid proxy URL configured: ${err.message}. Fix it in Admin → Proxy & MCP Lab or disable Proxy.`);
    e.code = 'INVALID_PROXY_URL';
    e.status = 400;
    throw e;
  }
  if (trimmed !== cachedAgentUrl || !cachedProxyPool) {
    try {
      cachedProxyPool = new ProxyAgent({
        uri: trimmed,
        connections: 32,
        keepAliveTimeout: 30_000
      });
      cachedAgentUrl = trimmed;
    } catch (err) {
      const e = new Error(`Could not initialize proxy agent: ${err.message}`);
      e.code = 'INVALID_PROXY_URL';
      e.status = 400;
      throw e;
    }
  }
  return { dispatcher: cachedProxyPool, viaProxy: true };
}

export function getSpeedTelemetry() {
  const direct = summarizeBucket(routeStats.direct);
  const proxy = summarizeBucket(routeStats.proxy);
  const viaProxy = Boolean(store.state.settings.proxyEnabled && store.state.settings.proxyUrl);
  return {
    activeRoute: viaProxy ? 'proxy' : 'direct',
    speedMode: store.state.settings.speedMode || 'auto',
    directCount: direct.count,
    directAvgMs: direct.avgMs,
    lastDirectMs: direct.lastMs,
    proxyCount: proxy.count,
    proxyAvgMs: proxy.avgMs,
    lastProxyMs: proxy.lastMs,
    direct,
    proxy
  };
}

export function getRecommendedDispatchTuning() {
  const mode = store.state.settings.speedMode || 'auto';
  const viaProxy = Boolean(store.state.settings.proxyEnabled && store.state.settings.proxyUrl);
  const bucket = viaProxy ? summarizeBucket(routeStats.proxy) : summarizeBucket(routeStats.direct);
  const baseConc = Math.max(1, Math.min(10, Number(store.state.settings.bulkDefaults?.concurrency || 3)));
  const baseDelay = Math.max(0, Math.min(5000, Number(store.state.settings.bulkDefaults?.delayMs ?? 450)));

  if (mode === 'turbo') {
    return {
      mode,
      viaProxy,
      concurrency: viaProxy ? Math.min(6, Math.max(baseConc, 4)) : Math.min(10, Math.max(baseConc, 6)),
      delayMs: viaProxy ? 180 : 90,
      burstMultiplier: 2.2,
      poolSockets: viaProxy ? 32 : 64,
      reason: viaProxy ? 'Turbo profile over Proxy' : 'Turbo zero-hop Direct pool (64 sockets)'
    };
  }
  if (mode === 'safe') {
    return {
      mode,
      viaProxy,
      concurrency: Math.min(2, baseConc),
      delayMs: Math.max(900, baseDelay),
      burstMultiplier: 1.0,
      poolSockets: viaProxy ? 32 : 64,
      reason: 'Conservative pacing to prevent rate limits'
    };
  }
  if (mode === 'balanced') {
    return {
      mode,
      viaProxy,
      concurrency: baseConc,
      delayMs: baseDelay,
      burstMultiplier: 1.5,
      poolSockets: viaProxy ? 32 : 64,
      reason: 'Manual configured concurrency & delay'
    };
  }

  // auto adaptive tuning based on live route health & latency
  if (bucket.circuitState === 'open') {
    return {
      mode: 'auto',
      viaProxy,
      concurrency: 1,
      delayMs: 2200,
      burstMultiplier: 0.75,
      poolSockets: viaProxy ? 32 : 64,
      reason: `Circuit open / rate-limited — cooling down (${bucket.cooldownSec || 15}s)`
    };
  }
  if (bucket.circuitState === 'degraded') {
    return {
      mode: 'auto',
      viaProxy,
      concurrency: Math.max(1, Math.min(2, baseConc)),
      delayMs: Math.max(1100, baseDelay * 2),
      burstMultiplier: 1.1,
      poolSockets: viaProxy ? 32 : 64,
      reason: `Latency degraded (p95 ${bucket.p95Ms ?? '—'}ms) — auto throttling`
    };
  }
  const fastDirect = !viaProxy && (bucket.avgMs === null || bucket.avgMs < 750);
  return {
    mode: 'auto',
    viaProxy,
    concurrency: fastDirect ? Math.min(8, Math.max(baseConc, 5)) : Math.min(6, Math.max(baseConc, viaProxy ? 3 : 4)),
    delayMs: fastDirect ? Math.min(baseDelay, 200) : viaProxy ? Math.max(320, baseDelay) : Math.min(baseDelay, 320),
    burstMultiplier: fastDirect ? 2.0 : 1.5,
    poolSockets: viaProxy ? 32 : 64,
    reason: fastDirect
      ? 'Healthy Direct mode (zero proxy hop) — high throughput active'
      : viaProxy
      ? 'Healthy Proxy mode — balanced concurrency'
      : 'Healthy Direct mode — adaptive pacing'
  };
}

// Periodically evict stale rate-limit buckets to prevent unbounded memory growth
setInterval(() => {
  for (const [k, arr] of userBuckets.entries()) {
    pruneBucket(arr, 60_000);
    if (!arr.length) userBuckets.delete(k);
  }
  for (const [k, arr] of supportMsgBuckets.entries()) {
    pruneBucket(arr, 60_000);
    if (!arr.length) supportMsgBuckets.delete(k);
  }
  for (const [k, arr] of supportImgBuckets.entries()) {
    pruneBucket(arr, 3_600_000);
    if (!arr.length) supportImgBuckets.delete(k);
  }
}, 5 * 60_000).unref?.();

export function checkProxyRateLimit(userId = 'system', endpoint = 'mcp', highLoadBoost = false, skipUserLimit = false) {
  const rl = store.state.settings.rateLimits;
  const usage = store.ensureDailyUsage();
  const isAdmin = userId === 'admin_bypass';

  // Adaptive burst scaling: expand global burst smoothly for healthy Direct mode or admin ops, throttle when degraded/open
  const baseGlobal = rl.globalPerMinute || 180;
  const adaptiveMult = getRecommendedDispatchTuning().burstMultiplier;
  const globalCap = Math.max(
    10,
    Math.ceil(baseGlobal * (isAdmin ? Math.max(2, adaptiveMult) : highLoadBoost ? adaptiveMult : Math.min(1.5, adaptiveMult)))
  );

  pruneBucket(globalBucket, 60_000);
  if (globalBucket.length >= globalCap) {
    store.addProxyLog({ userId, endpoint, status: 429, bytes: 0, latencyMs: 0, blocked: true, note: 'Global rate limit exceeded' });
    return { allowed: false, reason: `Global proxy rate limit reached (${globalCap}/min). Try again shortly.` };
  }

  if (!userBuckets.has(userId)) userBuckets.set(userId, []);
  const uBucket = userBuckets.get(userId);
  pruneBucket(uBucket, 60_000);
  if (!isAdmin && !skipUserLimit && uBucket.length >= (rl.userPerMinute || 30)) {
    store.addProxyLog({ userId, endpoint, status: 429, bytes: 0, latencyMs: 0, blocked: true, note: 'Per-user rate limit exceeded' });
    return { allowed: false, reason: `Rate limit reached (${rl.userPerMinute} requests/min). Please wait a moment.` };
  }

  if (usage.totalRequests >= (rl.dailyProxyRequests || 5000)) {
    store.addProxyLog({ userId, endpoint, status: 429, bytes: 0, latencyMs: 0, blocked: true, note: 'Daily proxy request quota reached' });
    return { allowed: false, reason: 'Daily server proxy request quota reached. Contact admin.' };
  }

  const maxBytes = (rl.dailyProxyMB || 250) * 1024 * 1024;
  if (usage.totalBytes >= maxBytes) {
    store.addProxyLog({ userId, endpoint, status: 429, bytes: 0, latencyMs: 0, blocked: true, note: 'Daily proxy bandwidth quota reached' });
    return { allowed: false, reason: 'Daily server proxy bandwidth quota reached. Contact admin.' };
  }

  globalBucket.push(Date.now());
  uBucket.push(Date.now());
  return { allowed: true };
}

export function checkSupportRateLimit(userId, hasImage = false) {
  const rl = store.state.settings.rateLimits;
  if (!supportMsgBuckets.has(userId)) supportMsgBuckets.set(userId, []);
  const msgB = supportMsgBuckets.get(userId);
  pruneBucket(msgB, 60_000);
  if (msgB.length >= (rl.supportMsgsPerMinute || 6)) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((msgB[0] + 60_000 - Date.now()) / 1000)),
      reason: `Support chat rate limit: max ${rl.supportMsgsPerMinute} messages/minute.`
    };
  }

  if (hasImage) {
    if (!supportImgBuckets.has(userId)) supportImgBuckets.set(userId, []);
    const imgB = supportImgBuckets.get(userId);
    pruneBucket(imgB, 3_600_000);
    if (imgB.length >= (rl.supportImagesPerHour || 8)) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((imgB[0] + 3_600_000 - Date.now()) / 1000)),
        reason: `Image upload limit: max ${rl.supportImagesPerHour} images/hour.`
      };
    }
    imgB.push(Date.now());
  }

  msgB.push(Date.now());
  return { allowed: true, remainingMinute: (rl.supportMsgsPerMinute || 6) - msgB.length };
}

export function getRateLimitSnapshot(userId = null) {
  const rl = store.state.settings.rateLimits;
  const usage = store.ensureDailyUsage();
  pruneBucket(globalBucket, 60_000);
  const uBucket = userId ? userBuckets.get(userId) || [] : [];
  if (userId) pruneBucket(uBucket, 60_000);
  return {
    globalUsedPerMin: globalBucket.length,
    globalLimitPerMin: rl.globalPerMinute,
    userUsedPerMin: uBucket.length,
    userLimitPerMin: rl.userPerMinute,
    dailyRequestsUsed: usage.totalRequests,
    dailyRequestsLimit: rl.dailyProxyRequests,
    dailyMBUsed: Number((usage.totalBytes / (1024 * 1024)).toFixed(3)),
    dailyMBLimit: rl.dailyProxyMB,
    blockedToday: usage.blockedCount,
    proxyEnabled: Boolean(store.state.settings.proxyEnabled && store.state.settings.proxyUrl),
    proxyPreview: maskProxyUrl(store.state.settings.proxyUrl),
    speed: getSpeedTelemetry()
  };
}

export async function proxiedFetch(url, options = {}, meta = {}) {
  const userId = meta.userId || 'system';
  let endpoint = meta.endpoint || '';
  if (!endpoint) {
    try { endpoint = new URL(url).pathname; } catch { endpoint = 'invalid-url'; }
  }
  let targetUrl;
  try {
    targetUrl = new URL(url);
    if (!['https:', 'http:'].includes(targetUrl.protocol)) throw new Error('Invalid protocol');
  } catch {
    const err = new Error(`Invalid target URL: ${String(url || '').slice(0, 80)}`);
    err.code = 'INVALID_URL';
    err.status = 400;
    throw err;
  }

  if (!meta.skipQuota) {
    const rlCheck = checkProxyRateLimit(userId, endpoint, Boolean(meta.highLoadBoost), Boolean(meta.skipUserLimit));
    if (!rlCheck.allowed) {
      const err = new Error(rlCheck.reason);
      err.code = 'RATE_LIMITED';
      err.status = 429;
      throw err;
    }
  }

  const configured = getProxyDispatcher();
  const attemptFetch = async (dispatcher, viaProxy) => {
    const started = Date.now();
    const controller = new AbortController();
    const timeoutMs = meta.timeoutMs || 15_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    recordRouteStart(viaProxy);
    try {
      const res = await undiciFetch(targetUrl.toString(), {
        ...options,
        dispatcher,
        signal: controller.signal
      });
      const buf = Buffer.from(await res.arrayBuffer());
      const latencyMs = Date.now() - started;

      const retryHeader = res.headers.get('retry-after');
      let retryAfterMs = 0;
      if (res.status === 429 && retryHeader) {
        const secs = Number(retryHeader);
        retryAfterMs = Number.isFinite(secs) ? secs * 1000 : Math.max(0, Date.parse(retryHeader) - Date.now()) || 0;
      }

      const isBlocked = res.status === 403 || res.status === 429 || res.status === 407;
      recordRouteEnd(viaProxy, latencyMs, {
        ok: res.ok,
        bytes: buf.byteLength,
        status: res.status,
        retryAfterMs,
        errorMsg: isBlocked ? `HTTP ${res.status}` : ''
      });
      store.addProxyLog({
        userId,
        endpoint,
        status: res.status,
        bytes: buf.byteLength,
        latencyMs,
        viaProxy,
        blocked: isBlocked,
        note: res.status === 407 ? 'Proxy authentication failed (HTTP 407)' : isBlocked ? `Upstream returned HTTP ${res.status}` : 'ok'
      });
      return {
        ok: res.ok,
        status: res.status,
        headers: res.headers,
        buffer: buf,
        text: () => buf.toString('utf8'),
        latencyMs,
        viaProxy
      };
    } catch (err) {
      const latencyMs = Date.now() - started;
      const isTimeout = err.name === 'AbortError' || /abort|timeout/i.test(err.message || '');
      const causeMsg = err.cause?.message ? ` (${err.cause.message})` : '';
      const wrapped = new Error(
        isTimeout
          ? `Request timed out after ${Math.round(timeoutMs / 1000)}s${viaProxy ? ' via proxy' : ''}.`
          : viaProxy
          ? `Proxy connection failed: ${err.message}${causeMsg}`
          : `Network error reaching Domino's: ${err.message}${causeMsg}`
      );
      wrapped.code = isTimeout ? 'TIMEOUT' : viaProxy ? 'PROXY_UNREACHABLE' : 'UPSTREAM_UNREACHABLE';
      wrapped.status = isTimeout ? 504 : 502;
      wrapped.viaProxy = viaProxy;
      wrapped.latencyMs = latencyMs;
      recordRouteEnd(viaProxy, latencyMs, { ok: false, bytes: 0, status: wrapped.status, errorMsg: wrapped.message });
      store.addProxyLog({
        userId,
        endpoint,
        status: wrapped.status,
        bytes: 0,
        latencyMs,
        viaProxy,
        blocked: true,
        note: wrapped.message
      });
      throw wrapped;
    } finally {
      clearTimeout(timer);
    }
  };

  if (meta.directFirst && configured.viaProxy) {
    try {
      const directRes = await attemptFetch(directPool, false);
      if (directRes.ok || (directRes.status !== 403 && directRes.status !== 429 && directRes.status < 500)) {
        return directRes;
      }
    } catch {
      // Fall back to configured proxy below
    }
    return await attemptFetch(configured.dispatcher, true);
  }

  return await attemptFetch(configured.dispatcher, configured.viaProxy);
}

const BUILTIN_IMG_DOMAINS = [
  'jflimages.co.in',
  'cdn.jflimages.co.in',
  'images.jflimages.co.in',
  'static.jflimages.co.in',
  'dominos.co.in',
  'images.dominos.co.in',
  'static.dominos.co.in',
  'api.dominos.co.in',
  'cloudfront.net',
  'amazonaws.com',
  'jubilantfoodworks.com',
  'jfl.co.in',
  'akamaized.net',
  'imgix.net',
  'azureedge.net',
  'edgesuite.net',
  'fastly.net',
  'jflfoodworks.com'
];

export function isAllowedImageUrl(rawUrl) {
  try {
    const normalized = String(rawUrl || '').startsWith('//') ? `https:${rawUrl}` : rawUrl;
    const u = new URL(normalized);
    if (!['https:', 'http:'].includes(u.protocol)) return false;
    const host = u.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.local') || net.isIP(host)) return false;
    const allow = [...new Set([...BUILTIN_IMG_DOMAINS, ...(store.state.settings.imageProxyAllowedDomains || [])])];
    return allow.some((d) => {
      const dom = String(d).toLowerCase().trim();
      return dom && (host === dom || host.endsWith('.' + dom));
    });
  } catch {
    return false;
  }
}
