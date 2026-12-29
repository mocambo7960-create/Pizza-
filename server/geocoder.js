// Real-time India geocoding (100% live coordinates, ZERO mock data).
// Exact 6-digit pincodes: India Post API (post office names) + OpenStreetMap Nominatim postalcode lookup (exact pin lat/lng).
// Landmarks/streets/reverse: OpenStreetMap Nominatim with compliant User-Agent + Open-Meteo India fallback.

const UA = 'SDominosOrdering/1.2 (https://github.com/mocambo7960-create/Pizza-)';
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

async function fetchNominatim(url, timeoutMs = 8000) {
  const wait = Math.max(0, 1080 - (Date.now() - lastNomCallAt));
  if (wait > 0 && wait <= 1150) await sleep(wait);
  lastNomCallAt = Date.now();
  return await fetchJson(url, { 'User-Agent': UA, Accept: 'application/json' }, timeoutMs);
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

const CITY_ALIAS = {
  bangalore: 'Bengaluru',
  bombay: 'Mumbai',
  calcutta: 'Kolkata',
  madras: 'Chennai',
  poona: 'Pune',
  gurgaon: 'Gurugram',
  'sahibzada ajit singh nagar': 'Mohali',
  's.a.s. nagar': 'Mohali'
};

async function lookupNominatimPostal(pin) {
  try {
    const params = new URLSearchParams({
      postalcode: pin,
      countrycodes: 'in',
      format: 'jsonv2',
      addressdetails: '1',
      limit: '1'
    });
    const rows = await fetchNominatim(`https://nominatim.openstreetmap.org/search?${params.toString()}`);
    if (Array.isArray(rows) && rows[0] && Number.isFinite(Number(rows[0].lat)) && Number.isFinite(Number(rows[0].lon))) {
      return formatNominatim(rows[0]);
    }
  } catch {
    // fall through
  }
  return null;
}

export async function lookupIndiaPincode(pincode) {
  const pin = String(pincode || '').trim();
  if (!/^\d{6}$/.test(pin)) return [];
  const cKey = `pin:${pin}`;
  const hit = cacheGet(cKey);
  if (hit) return hit;

  const [postResp, nomPin] = await Promise.all([
    fetchJson(`https://api.postalpincode.in/pincode/${pin}`, { Accept: 'application/json' }).catch(() => null),
    lookupNominatimPostal(pin)
  ]);

  const entry = Array.isArray(postResp) ? postResp[0] : null;
  const postOffices = entry?.Status === 'Success' && Array.isArray(entry.PostOffice) ? entry.PostOffice : [];

  if (!postOffices.length && nomPin) {
    const onlyPin = [{
      ...nomPin,
      name: `${nomPin.suburb || nomPin.city || pin} (${pin})`,
      pincode: pin,
      coordPrecision: 'exact_pincode',
      source: 'osm_postal_live'
    }];
    cacheSet(cKey, onlyPin);
    return onlyPin;
  }

  if (!postOffices.length) return [];

  const first = postOffices[0];
  const districtRaw = first.District || first.Region || '';
  const state = first.State || '';
  const cleanDistrict = CITY_ALIAS[districtRaw.toLowerCase()] || districtRaw.replace(/\s*\(.*?\)\s*/g, '').trim();
  const cleanLocality = String(first.Name || '').replace(/\s*\(.*?\)\s*/g, '').trim();

  let coords = nomPin ? { lat: nomPin.lat, lng: nomPin.lng, precision: 'exact_pincode' } : null;

  if (!coords && cleanLocality) {
    try {
      const q = [cleanLocality, cleanDistrict, state, 'India'].filter(Boolean).join(', ');
      const params = new URLSearchParams({ q, format: 'jsonv2', addressdetails: '1', countrycodes: 'in', limit: '1' });
      const rows = await fetchNominatim(`https://nominatim.openstreetmap.org/search?${params.toString()}`);
      if (Array.isArray(rows) && rows[0] && Number.isFinite(Number(rows[0].lat)) && Number.isFinite(Number(rows[0].lon))) {
        coords = { lat: Number(rows[0].lat), lng: Number(rows[0].lon), precision: 'locality_exact' };
      }
    } catch {
      // fall through
    }
  }

  if (!coords) {
    try {
      let om = await searchOpenMeteoIndia(cleanDistrict || state, 1);
      if (!om[0] && cleanLocality) om = await searchOpenMeteoIndia(cleanLocality, 1);
      if (om[0]) coords = { lat: om[0].lat, lng: om[0].lng, precision: 'district_approx' };
    } catch {
      // leave null if coord lookup fails
    }
  }

  const places = postOffices.slice(0, 6).map((po) => ({
    placeId: `pin:${pin}:${po.Name}`,
    name: `${po.Name} (${pin})`,
    displayName: `${po.Name}, ${po.Block || ''} ${po.District}, ${po.State} ${pin}, India`.replace(/\s+/g, ' ').trim(),
    lat: coords?.lat ?? null,
    lng: coords?.lng ?? null,
    coordPrecision: coords?.precision || 'none',
    city: po.District || po.Block || nomPin?.city || '',
    state: po.State || nomPin?.state || '',
    pincode: pin,
    road: '',
    suburb: po.Name,
    source: nomPin ? 'india_post_exact' : 'india_post_live'
  }));
  cacheSet(cKey, places);
  return places;
}

export async function searchIndiaPlaces(query, limit = 6) {
  const q = String(query || '').trim();
  if (q.length < 2) return [];
  const cKey = `s:${q.toLowerCase()}:${limit}`;
  const hit = cacheGet(cKey);
  if (hit) return hit;

  // 0. If exact 6-digit Indian pincode, resolve real Post Offices + exact postalcode coordinates
  if (/^\d{6}$/.test(q)) {
    const pinResults = await lookupIndiaPincode(q);
    if (pinResults.length) {
      cacheSet(cKey, pinResults.slice(0, limit));
      return pinResults.slice(0, limit);
    }
  }

  // 1. Try OpenStreetMap Nominatim (rich landmark/street/locality resolution)
  try {
    const params = new URLSearchParams({
      q,
      format: 'jsonv2',
      addressdetails: '1',
      countrycodes: 'in',
      limit: String(Math.min(8, Math.max(1, limit)))
    });
    const rows = await fetchNominatim(`https://nominatim.openstreetmap.org/search?${params.toString()}`);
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
    const row = await fetchNominatim(`https://nominatim.openstreetmap.org/reverse?${params.toString()}`);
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
