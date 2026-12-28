// Live self-test for S Domino's Ordering — run with `npm run test:live` while server is running.
// Tests using the CURRENT machine's IP (or configured Indian proxy). ZERO mock data.
const BASE = process.env.TEST_BASE_URL || 'http://127.0.0.1:8080';
const ADMIN_EMAIL = process.env.TEST_ADMIN_EMAIL || 'parthgulyani7960@gmail.com';

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`);
}

async function run() {
  // 1. Server health
  const health = await fetch(`${BASE}/api/health`).then((r) => r.json());
  record('Server /api/health', Boolean(health.ok), `proxyEnabled=${health.proxyEnabled}, activeSessions=${health.activeSessions}`);

  // 2. Malformed JSON -> JSON 400 (never HTML 500)
  const badJsonRes = await fetch(`${BASE}/api/location/resolve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{broken'
  });
  const badJson = await badJsonRes.json().catch(() => ({}));
  record('JSON Error Handling', badJsonRes.status === 400 && Boolean(badJson.error), `HTTP ${badJsonRes.status} (${badJson.code || badJson.error})`);

  // 3. SSRF image proxy protection
  const ssrfRes = await fetch(`${BASE}/api/image-proxy?url=${encodeURIComponent('http://169.254.169.254/latest/meta-data/')}`);
  record('SSRF Image Guard', ssrfRes.status === 400, `HTTP ${ssrfRes.status}`);

  // 4. Live India Post pincode + coordinates
  for (const pin of ['110001', '560038']) {
    const data = await fetch(`${BASE}/api/location/search?q=${pin}`).then((r) => r.json());
    const first = data.places?.[0];
    const ok = Boolean(first && Number.isFinite(Number(first.lat)) && Number.isFinite(Number(first.lng)) && first.lat !== null);
    record(`Live Pincode ${pin}`, ok, first ? `${first.name} (${first.lat}, ${first.lng}) [${first.source}]` : 'No match');
  }

  // 5. Admin session + live checks
  const login = await fetch(`${BASE}/api/auth/google-login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: ADMIN_EMAIL, name: 'Admin' })
  }).then((r) => r.json());
  const auth = { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/json' };
  record('Admin Auth', Boolean(login.token && login.user?.isAdmin), `email=${login.user?.email}`);

  // 6. Reject invalid proxy URL (no silent direct leak)
  const badProxyRes = await fetch(`${BASE}/api/admin/settings`, {
    method: 'PUT',
    headers: auth,
    body: JSON.stringify({ proxyUrl: 'ftp://invalid:8080' })
  });
  record('Invalid Proxy Guard', badProxyRes.status === 400, `HTTP ${badProxyRes.status}`);

  // 7. Reject invalid OTP phone
  const badPhoneRes = await fetch(`${BASE}/api/admin/accounts/otp-onboard`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ phone: '12345', category: 'fresh' })
  });
  record('OTP Phone Validation', badPhoneRes.status === 400, `HTTP ${badPhoneRes.status}`);

  // 8. Live Domino's MCP probe using THIS machine's IP (or configured proxy)
  let egressInfo = 'unknown';
  try {
    const ipData = await fetch('https://ipinfo.io/json').then((r) => r.json());
    egressInfo = `${ipData.country || '?'} (${ipData.org || 'ISP'})`;
  } catch {}
  console.log(`INFO  Detected egress: ${egressInfo}`);

  const probe = await fetch(`${BASE}/api/admin/connections/probe`, {
    method: 'POST',
    headers: auth
  }).then((r) => r.json());
  record(
    "Domino's MCP Reachability",
    Boolean(probe.ok),
    `mode=${probe.mode}, status=${probe.status}, pop=${probe.cfPop || '—'}, viaProxy=${probe.viaProxy}, ${probe.latencyMs}ms — ${probe.message}`
  );

  // 9. System health check
  const hc = await fetch(`${BASE}/api/admin/health-check`, { headers: auth }).then((r) => r.json());
  record('System Health API', Boolean(hc.ok), `overall=${hc.overall}, checks=${hc.checks?.length}`);

  const passed = results.filter((r) => r.ok).length;
  console.log(`\nSummary: ${passed}/${results.length} passed.`);
  if (!probe.ok && probe.mode === 'cloudfront_blocked') {
    console.log(`Note: Domino's CloudFront blocked this request (POP: ${probe.cfPop || 'unknown'}, egress: ${egressInfo}). Check if a VPN/WARP/Private Relay/IPv6 is routing outside India, or test mobile hotspot vs broadband.`);
  }
  process.exit(passed === results.length ? 0 : 1);
}

run().catch((err) => {
  console.error('Self-test failed to connect:', err.message);
  process.exit(1);
});
