// Real-time India geocoding (100% live coordinates, ZERO mock data).
// Exact 6-digit pincodes: India Post API (post office names) + OpenStreetMap Nominatim postalcode lookup (exact pin lat/lng).
// Landmarks/streets/reverse: OpenStreetMap Nominatim with compliant User-Agent + Open-Meteo India fallback.

const UA = 'SDominosOrdering/1.3 (https://github.com/mocambo7960-create/Pizza-)';
const cache = new Map();
let lastNomCallAt = 0;
let nomQueue = Promise.resolve();

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function toValidCoord(val, min = -90, max = 90) {
  if (val === null || val === undefined || typeof val === 'boolean') return null;
  if (typeof val === 'string' && val.trim() === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

export function hasValidCoords(lat, lng) {
  const nLat = toValidCoord(lat, -90, 90);
  const nLng = toValidCoord(lng, -180, 180);
  if (nLat === null || nLng === null) return false;
  // Reject (0, 0) Null Island sentinel produced by Number(null) / Number('')
  if (Math.abs(nLat) < 0.0001 && Math.abs(nLng) < 0.0001) return false;
  return true;
}

function isWithinIndiaBounds(lat, lng) {
  const nLat = toValidCoord(lat, -90, 90);
  const nLng = toValidCoord(lng, -180, 180);
  return nLat !== null && nLng !== null && nLat >= 6 && nLat <= 38 && nLng >= 67 && nLng <= 98;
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
    const text = await res.text();
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

function fetchNominatim(url, timeoutMs = 8000) {
  const task = nomQueue.then(async () => {
    const wait = Math.max(0, 1080 - (Date.now() - lastNomCallAt));
    if (wait > 0 && wait <= 1200) await sleep(wait);
    lastNomCallAt = Date.now();
    return await fetchJson(url, { 'User-Agent': UA, Accept: 'application/json' }, timeoutMs);
  });
  nomQueue = task.catch(() => {});
  return task;
}

function cacheGet(key) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.data;
  return null;
}

function cacheSet(key, data) {
  cache.set(key, { at: Date.now(), data });
  if (cache.size > 400) cache.delete(cache.keys().next().value);
}

function formatNominatim(raw) {
  const addr = raw.address || {};
  const city = addr.city || addr.town || addr.village || addr.county || addr.state_district || addr.state || '';
  const pincode = addr.postcode ? String(addr.postcode).replace(/\D/g, '').slice(0, 6) : '';
  const name = raw.name || addr.suburb || addr.neighbourhood || addr.road || String(raw.display_name || '').split(',')[0] || '';
  return {
    placeId: `osm:${raw.osm_type || 'n'}${raw.osm_id || raw.place_id}`,
    name,
    displayName: raw.display_name || name,
    lat: toValidCoord(raw.lat, -90, 90),
    lng: toValidCoord(raw.lon, -180, 180),
    city,
    state: addr.state || '',
    pincode,
    road: addr.road || '',
    suburb: addr.suburb || addr.neighbourhood || '',
    source: 'osm_nominatim'
  };
}

function formatPhotonFeature(feat) {
  const coords = feat?.geometry?.coordinates;
  if (!Array.isArray(coords) || coords.length < 2) return null;
  const lng = toValidCoord(coords[0], -180, 180);
  const lat = toValidCoord(coords[1], -90, 90);
  if (lat === null || lng === null || !isWithinIndiaBounds(lat, lng)) return null;
  const p = feat.properties || {};
  const countryCode = String(p.countrycode || p.country || '').toUpperCase();
  if (countryCode && countryCode !== 'IN' && countryCode !== 'INDIA') return null;
  const name = String(p.name || p.street || p.district || p.city || '').trim();
  const city = String(p.city || p.county || p.state || '').trim();
  const state = String(p.state || '').trim();
  const pincode = p.postcode ? String(p.postcode).replace(/\D/g, '').slice(0, 6) : '';
  const displayName = [p.name, p.street, p.district, p.city, p.state, pincode, 'India'].filter(Boolean).join(', ');
  return {
    placeId: `ph:${p.osm_type || 'n'}${p.osm_id || `${lat.toFixed(4)}_${lng.toFixed(4)}`}`,
    name: name || displayName.split(',')[0] || 'India Location',
    displayName: displayName || name,
    lat,
    lng,
    city,
    state,
    pincode,
    road: String(p.street || ''),
    suburb: String(p.district || p.locality || ''),
    source: 'photon_osm'
  };
}

async function searchPhotonIndia(query, limit = 6) {
  try {
    const params = new URLSearchParams({
      q: query,
      limit: String(Math.min(10, Math.max(2, limit * 2))),
      lang: 'en',
      lat: '22.5937',
      lon: '78.9629'
    });
    const data = await fetchJson(`https://photon.komoot.io/api/?${params.toString()}`, { 'User-Agent': UA, Accept: 'application/json' }, 7000);
    const out = [];
    const seen = new Set();
    for (const f of data?.features || []) {
      const formatted = formatPhotonFeature(f);
      if (!formatted || seen.has(formatted.placeId)) continue;
      seen.add(formatted.placeId);
      out.push(formatted);
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

async function reversePhotonIndia(lat, lng) {
  try {
    const params = new URLSearchParams({ lat: String(lat), lon: String(lng), lang: 'en' });
    const data = await fetchJson(`https://photon.komoot.io/reverse?${params.toString()}`, { 'User-Agent': UA, Accept: 'application/json' }, 6000);
    const feat = data?.features?.[0];
    if (!feat) return null;
    const formatted = formatPhotonFeature(feat);
    if (!formatted) return null;
    return { ...formatted, lat, lng };
  } catch {
    return null;
  }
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
    try {
      const params = new URLSearchParams({ name: term, count: '10', language: 'en', format: 'json' });
      const data = await fetchJson(`https://geocoding-api.open-meteo.com/v1/search?${params.toString()}`, { Accept: 'application/json' });
      for (const r of data?.results || []) {
        if (String(r.country_code || '').toUpperCase() !== 'IN') continue;
        if (seen.has(r.id)) continue;
        const lat = toValidCoord(r.latitude, -90, 90);
        const lng = toValidCoord(r.longitude, -180, 180);
        if (lat === null || lng === null) continue;
        seen.add(r.id);
        out.push({
          placeId: `om:${r.id}`,
          name: r.name,
          displayName: [r.name, r.admin2, r.admin1, 'India'].filter(Boolean).join(', '),
          lat,
          lng,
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
    } catch {
      // continue next term
    }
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
  's.a.s. nagar': 'Mohali',
  allahabad: 'Prayagraj',
  benares: 'Varanasi',
  baroda: 'Vadodara',
  cochin: 'Kochi',
  trivandrum: 'Thiruvananthapuram'
};

function cleanPostOfficeName(raw) {
  return String(raw || '')
    .replace(/\s*\(.*?\)\s*/g, ' ')
    .replace(/\b(S\.?O\.?|B\.?O\.?|H\.?O\.?|G\.?P\.?O\.?|MDG|PO)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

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
    if (Array.isArray(rows) && rows[0] && hasValidCoords(rows[0].lat, rows[0].lon)) {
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

  if (!postOffices.length && nomPin && hasValidCoords(nomPin.lat, nomPin.lng)) {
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

  if (!postOffices.length) {
    // Try Photon fallback directly on the pincode
    const phPin = await searchPhotonIndia(`${pin} India`, 3);
    if (phPin.length) {
      const mapped = phPin.map((p) => ({ ...p, pincode: pin, coordPrecision: 'postal_approx' }));
      cacheSet(cKey, mapped);
      return mapped;
    }
    return [];
  }

  const first = postOffices[0];
  const districtRaw = first.District || first.Region || '';
  const state = first.State || '';
  const cleanDistrict = CITY_ALIAS[districtRaw.toLowerCase()] || cleanPostOfficeName(districtRaw);
  const cleanLocality = cleanPostOfficeName(first.Name || '');

  let coords = nomPin && hasValidCoords(nomPin.lat, nomPin.lng) ? { lat: nomPin.lat, lng: nomPin.lng, precision: 'exact_pincode' } : null;

  if (!coords && cleanLocality) {
    try {
      const q = [cleanLocality, cleanDistrict, state, 'India'].filter(Boolean).join(', ');
      const params = new URLSearchParams({ q, format: 'jsonv2', addressdetails: '1', countrycodes: 'in', limit: '1' });
      const rows = await fetchNominatim(`https://nominatim.openstreetmap.org/search?${params.toString()}`);
      if (Array.isArray(rows) && rows[0] && hasValidCoords(rows[0].lat, rows[0].lon)) {
        coords = { lat: Number(rows[0].lat), lng: Number(rows[0].lon), precision: 'locality_exact' };
      }
    } catch {
      // fall through
    }
  }

  if (!coords) {
    const phQ = [cleanLocality, cleanDistrict, state, pin].filter(Boolean).join(' ');
    const ph = await searchPhotonIndia(phQ, 1);
    if (ph[0] && hasValidCoords(ph[0].lat, ph[0].lng)) {
      coords = { lat: ph[0].lat, lng: ph[0].lng, precision: 'locality_photon' };
    }
  }

  if (!coords) {
    try {
      let om = await searchOpenMeteoIndia(cleanDistrict || state, 1);
      if (!om[0] && cleanLocality) om = await searchOpenMeteoIndia(cleanLocality, 1);
      if (om[0] && hasValidCoords(om[0].lat, om[0].lng)) {
        coords = { lat: om[0].lat, lng: om[0].lng, precision: 'district_approx' };
      }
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
    city: cleanDistrict || po.District || po.Block || nomPin?.city || '',
    state: po.State || nomPin?.state || '',
    pincode: pin,
    road: '',
    suburb: cleanPostOfficeName(po.Name) || po.Name,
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
      const sliced = pinResults.slice(0, limit);
      cacheSet(cKey, sliced);
      return sliced;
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
      const formatted = rows.map(formatNominatim).filter((p) => hasValidCoords(p.lat, p.lng));
      if (formatted.length) {
        cacheSet(cKey, formatted);
        return formatted;
      }
    }
  } catch {
    // Fall through cleanly
  }

  // 2. Try Photon (OSM-based, fast, no strict 1req/sec mutex limit)
  const photon = await searchPhotonIndia(q, limit);
  if (photon.length) {
    cacheSet(cKey, photon);
    return photon;
  }

  // 3. Embedded 6-digit Indian pincode inside a longer query (e.g. "Indiranagar 560038")
  const pinMatch = q.match(/\b([1-9]\d{5})\b/);
  if (pinMatch) {
    const pinResults = await lookupIndiaPincode(pinMatch[1]);
    if (pinResults.length) {
      const sliced = pinResults.slice(0, limit);
      cacheSet(cKey, sliced);
      return sliced;
    }
  }

  // 4. Real fallback: Open-Meteo Geocoding API (India-filtered live coordinates)
  const fallback = await searchOpenMeteoIndia(q, limit);
  if (fallback.length) cacheSet(cKey, fallback);
  return fallback;
}

export async function reverseGeocodeIndia(lat, lng) {
  const nLat = toValidCoord(lat, -90, 90);
  const nLng = toValidCoord(lng, -180, 180);
  if (nLat === null || nLng === null || !hasValidCoords(nLat, nLng)) {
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
      if (!hasValidCoords(place.lat, place.lng)) {
        place.lat = nLat;
        place.lng = nLng;
      }
      cacheSet(cKey, place);
      return place;
    }
  } catch {
    // Try Photon reverse fallback
  }

  const photonPlace = await reversePhotonIndia(nLat, nLng);
  if (photonPlace) {
    cacheSet(cKey, photonPlace);
    return photonPlace;
  }

  // Fall back to exact GPS coordinate object (zero fake street name)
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
