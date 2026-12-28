// Real-time India geocoding (100% live coordinates, ZERO mock data).
// Primary: OpenStreetMap Nominatim (rich street/landmark/reverse geocoding).
// Live Fallback: Open-Meteo Geocoding API (fast, free, zero-key real coordinates filtered to India).

const UA = 'Mozilla/5.0 (compatible; SDominosOrdering/1.2; +https://sdominos.local)';
const cache = new Map();
let lastNomCallAt = 0;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJson(url, headers = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function cacheGet(key) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.data;
  return null;
}

function cacheSet(key, data) {
  cache.set(key, { at: Date.now(), data });
  if (cache.size > 300) cache.delete(cache.keys().next().value);
}

function formatNominatim(raw) {
  const addr = raw.address || {};
  const city = addr.city || addr.town || addr.village || addr.county || addr.state_district || addr.state || '';
  const pincode = addr.postcode || '';
  const name = raw.name || addr.suburb || addr.neighbourhood || addr.road || String(raw.display_name || '').split(',')[0] || '';
  return {
    placeId: `osm:${raw.osm_type || 'n'}${raw.osm_id || raw.place_id}`,
    name,
    displayName: raw.display_name || name,
    lat: Number(raw.lat),
    lng: Number(raw.lon),
    city,
    state: addr.state || '',
    pincode,
    road: addr.road || '',
    suburb: addr.suburb || addr.neighbourhood || '',
    source: 'osm_nominatim'
  };
}

async function searchOpenMeteoIndia(query, limit = 6) {
  // Try full query first; if multi-word returns empty, also try individual city tokens
  const tries = [query];
  const parts = query.split(/[\s,]+/).filter((w) => w.length >= 3);
  if (parts.length > 1) {
    tries.push(parts[parts.length - 1], parts[0]);
  }
  const seen = new Set();
  const out = [];
  for (const term of tries) {
    const params = new URLSearchParams({ name: term, count: '10', language: 'en', format: 'json' });
    const data = await fetchJson(`https://geocoding-api.open-meteo.com/v1/search?${params.toString()}`, { Accept: 'application/json' });
    for (const r of data?.results || []) {
      if (String(r.country_code || '').toUpperCase() !== 'IN') continue;
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      out.push({
        placeId: `om:${r.id}`,
        name: r.name,
        displayName: [r.name, r.admin2, r.admin1, 'India'].filter(Boolean).join(', '),
        lat: Number(r.latitude),
        lng: Number(r.longitude),
        city: r.name || r.admin2 || '',
        state: r.admin1 || '',
        pincode: '',
        road: '',
        suburb: r.admin2 || '',
        source: 'open_meteo'
      });
      if (out.length >= limit) return out;
    }
    if (out.length >= limit) break;
  }
  return out;
}

export async function lookupIndiaPincode(pincode) {
  const pin = String(pincode || '').trim();
  if (!/^\d{6}$/.test(pin)) return [];
  const cKey = `pin:${pin}`;
  const hit = cacheGet(cKey);
  if (hit) return hit;

  try {
    const data = await fetchJson(`https://api.postalpincode.in/pincode/${pin}`, { Accept: 'application/json' });
    const entry = Array.isArray(data) ? data[0] : null;
    if (entry?.Status !== 'Success' || !Array.isArray(entry.PostOffice) || !entry.PostOffice.length) return [];

    const first = entry.PostOffice[0];
    const district = first.District || first.Region || '';
    const state = first.State || '';
    // Resolve real coordinates for the pincode's real district/state
    const CITY_ALIAS = { bangalore: 'Bengaluru', bombay: 'Mumbai', calcutta: 'Kolkata', madras: 'Chennai', poona: 'Pune', gurgaon: 'Gurugram' };
    const cleanDistrict = CITY_ALIAS[district.toLowerCase()] || district.replace(/\s*\(.*?\)\s*/g, '').trim();
    let coords = null;
    try {
      let om = await searchOpenMeteoIndia(cleanDistrict || state, 1);
      if (!om[0] && first.Name) om = await searchOpenMeteoIndia(first.Name, 1);
      if (om[0]) coords = { lat: om[0].lat, lng: om[0].lng };
    } catch {
      // leave null if coord lookup fails
    }

    const places = entry.PostOffice.slice(0, 6).map((po) => ({
      placeId: `pin:${pin}:${po.Name}`,
      name: `${po.Name} (${pin})`,
      displayName: `${po.Name}, ${po.Block || ''} ${po.District}, ${po.State} ${pin}, India`.replace(/\s+/g, ' ').trim(),
      lat: coords?.lat ?? null,
      lng: coords?.lng ?? null,
      city: po.District || po.Block || '',
      state: po.State || '',
      pincode: pin,
      road: '',
      suburb: po.Name,
      source: 'india_post_live'
    }));
    cacheSet(cKey, places);
    return places;
  } catch {
    return [];
  }
}

export async function searchIndiaPlaces(query, limit = 6) {
  const q = String(query || '').trim();
  if (q.length < 2) return [];
  const cKey = `s:${q.toLowerCase()}:${limit}`;
  const hit = cacheGet(cKey);
  if (hit) return hit;

  // 0. If exact 6-digit Indian pincode, resolve real Post Offices via India Post API + coordinates
  if (/^\d{6}$/.test(q)) {
    const pinResults = await lookupIndiaPincode(q);
    if (pinResults.length) {
      cacheSet(cKey, pinResults.slice(0, limit));
      return pinResults.slice(0, limit);
    }
  }

  // 1. Try OpenStreetMap Nominatim (rich landmark/street/pincode resolution)
  try {
    const wait = Math.max(0, 1050 - (Date.now() - lastNomCallAt));
    if (wait > 0 && wait <= 1100) await sleep(wait);
    lastNomCallAt = Date.now();
    const params = new URLSearchParams({
      q,
      format: 'jsonv2',
      addressdetails: '1',
      countrycodes: 'in',
      limit: String(Math.min(8, Math.max(1, limit)))
    });
    const rows = await fetchJson(`https://nominatim.openstreetmap.org/search?${params.toString()}`, {
      'User-Agent': UA,
      Accept: 'application/json'
    });
    if (Array.isArray(rows) && rows.length) {
      const formatted = rows.map(formatNominatim).filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng));
      if (formatted.length) {
        cacheSet(cKey, formatted);
        return formatted;
      }
    }
  } catch {
    // Fall through cleanly to Open-Meteo real India geocoding
  }

  // 2. Real fallback: Open-Meteo Geocoding API (India-filtered live coordinates)
  const fallback = await searchOpenMeteoIndia(q, limit);
  if (fallback.length) cacheSet(cKey, fallback);
  return fallback;
}

export async function reverseGeocodeIndia(lat, lng) {
  const nLat = Number(lat);
  const nLng = Number(lng);
  if (!Number.isFinite(nLat) || !Number.isFinite(nLng)) {
    throw new Error('Valid latitude and longitude coordinates are required.');
  }
  const cKey = `r:${nLat.toFixed(4)}:${nLng.toFixed(4)}`;
  const hit = cacheGet(cKey);
  if (hit) return hit;

  try {
    const params = new URLSearchParams({ lat: String(nLat), lon: String(nLng), format: 'jsonv2', addressdetails: '1', zoom: '18' });
    const row = await fetchJson(`https://nominatim.openstreetmap.org/reverse?${params.toString()}`, {
      'User-Agent': UA,
      Accept: 'application/json'
    });
    if (row && !row.error) {
      const place = formatNominatim(row);
      cacheSet(cKey, place);
      return place;
    }
  } catch {
    // Fall back to exact GPS coordinate object (zero fake street name)
  }
  const raw = {
    placeId: `gps:${nLat.toFixed(5)},${nLng.toFixed(5)}`,
    name: `${nLat.toFixed(5)}, ${nLng.toFixed(5)}`,
    displayName: `GPS Coordinates (${nLat.toFixed(5)}, ${nLng.toFixed(5)})`,
    lat: nLat,
    lng: nLng,
    city: '',
    state: '',
    pincode: '',
    road: '',
    suburb: '',
    source: 'browser_gps'
  };
  cacheSet(cKey, raw);
  return raw;
}
