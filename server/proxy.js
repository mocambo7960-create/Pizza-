import net from 'node:net';
import { Agent, ProxyAgent, fetch as undiciFetch } from 'undici';
import { store } from './store.js';

const userBuckets = new Map();
const globalBucket = [];
const supportMsgBuckets = new Map();
const supportImgBuckets = new Map();

// High-speed keep-alive HTTP connection pools for BOTH direct (no proxy) and proxied traffic
const directPool = new Agent({
  connections: 32,
  pipelining: 1,
  keepAliveTimeout: 30_000,
  keepAliveMaxTimeout: 60_000
});

let cachedAgentUrl = '';
let cachedProxyPool = null;

// Live latency & throughput telemetry comparing Direct vs Proxy speed
const speedStats = {
  directCount: 0,
  directTotalMs: 0,
  proxyCount: 0,
  proxyTotalMs: 0,
  lastDirectMs: null,
  lastProxyMs: null
};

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
  return {
    directCount: speedStats.directCount,
    directAvgMs: speedStats.directCount ? Math.round(speedStats.directTotalMs / speedStats.directCount) : null,
    lastDirectMs: speedStats.lastDirectMs,
    proxyCount: speedStats.proxyCount,
    proxyAvgMs: speedStats.proxyCount ? Math.round(speedStats.proxyTotalMs / speedStats.proxyCount) : null,
    lastProxyMs: speedStats.lastProxyMs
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

export function checkProxyRateLimit(userId = 'system', endpoint = 'mcp', highLoadBoost = false) {
  const rl = store.state.settings.rateLimits;
  const usage = store.ensureDailyUsage();
  const isAdmin = userId === 'admin_bypass';

  // Adaptive burst scaling: expand global burst smoothly during heavy bulk dispatch or admin ops
  const baseGlobal = rl.globalPerMinute || 180;
  const globalCap = isAdmin ? Math.ceil(baseGlobal * 2) : highLoadBoost ? Math.ceil(baseGlobal * 1.5) : baseGlobal;

  pruneBucket(globalBucket, 60_000);
  if (globalBucket.length >= globalCap) {
    store.addProxyLog({ userId, endpoint, status: 429, bytes: 0, latencyMs: 0, blocked: true, note: 'Global rate limit exceeded' });
    return { allowed: false, reason: `Global proxy rate limit reached (${globalCap}/min). Try again shortly.` };
  }

  if (!userBuckets.has(userId)) userBuckets.set(userId, []);
  const uBucket = userBuckets.get(userId);
  pruneBucket(uBucket, 60_000);
  if (!isAdmin && uBucket.length >= (rl.userPerMinute || 30)) {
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

  const rlCheck = checkProxyRateLimit(userId, endpoint, Boolean(meta.highLoadBoost));
  if (!rlCheck.allowed) {
    const err = new Error(rlCheck.reason);
    err.code = 'RATE_LIMITED';
    err.status = 429;
    throw err;
  }

  const { dispatcher, viaProxy } = getProxyDispatcher();
  const started = Date.now();
  const controller = new AbortController();
  const timeoutMs = meta.timeoutMs || 15_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await undiciFetch(targetUrl.toString(), {
      ...options,
      dispatcher,
      signal: controller.signal
    });
    const buf = Buffer.from(await res.arrayBuffer());
    const latencyMs = Date.now() - started;

    if (viaProxy) {
      speedStats.proxyCount += 1;
      speedStats.proxyTotalMs += latencyMs;
      speedStats.lastProxyMs = latencyMs;
    } else {
      speedStats.directCount += 1;
      speedStats.directTotalMs += latencyMs;
      speedStats.lastDirectMs = latencyMs;
    }

    const isBlocked = res.status === 403 || res.status === 429 || res.status === 407;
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
}

export function isAllowedImageUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (!['https:', 'http:'].includes(u.protocol)) return false;
    const host = u.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.local') || net.isIP(host)) return false;
    const allow = store.state.settings.imageProxyAllowedDomains || ['dominos.co.in', 'cloudfront.net'];
    return allow.some((d) => {
      const dom = d.toLowerCase().trim();
      return dom && (host === dom || host.endsWith('.' + dom));
    });
  } catch {
    return false;
  }
}
