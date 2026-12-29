// Official Domino's India MCP 16-tool specification and real-time menu normalizer.
// ZERO mock stores, ZERO mock products, ZERO fake prices.

export const MCP_TOOLS_SPEC = [
  {
    name: 'manage-auth-otp',
    category: 'Auth',
    safety: 'mutating',
    requiresSession: false,
    description: 'Send or verify mobile OTP for Domino\'s India login. action=SEND or action=VERIFY returns sessionToken, saved addresses, and recent orders.',
    sampleArgs: { request: { action: 'SEND', mobile: '98XXXXXXXX' } }
  },
  {
    name: 'refresh-auth-token',
    category: 'Auth',
    safety: 'mutating',
    requiresSession: true,
    description: 'Refreshes an expired OTP sessionToken after a 401 response.',
    sampleArgs: { sessionToken: '<sessionToken>' }
  },
  {
    name: 'resolve-delivery-store',
    category: 'Location',
    safety: 'read-only',
    requiresSession: true,
    description: 'Resolves the nearest Domino\'s store using latitude/longitude, searchQuery landmark, or placeId.',
    sampleArgs: { latitude: 28.6317695, longitude: 77.2193804 }
  },
  {
    name: 'browse-menu',
    category: 'Menu',
    safety: 'read-only',
    requiresSession: true,
    description: 'Fetches CURATED_CATEGORIES, CURATED_PRODUCTS, SUB_CATEGORIES, or full paginated catalog (showAll=true, page=1) with live prices, images, and availability.',
    sampleArgs: { showAll: true, page: 1 }
  },
  {
    name: 'get-combos',
    category: 'Menu',
    safety: 'read-only',
    requiresSession: true,
    description: 'Returns dynamic value combo offers grouped by selectable product groups for the active store.',
    sampleArgs: {}
  },
  {
    name: 'get-bestsellers',
    category: 'Menu',
    safety: 'read-only',
    requiresSession: true,
    description: 'Returns BESTSELLER or NUTRITION product recommendations for the active store.',
    sampleArgs: { type: 'BESTSELLER' }
  },
  {
    name: 'get-loyalty-menu',
    category: 'Loyalty',
    safety: 'read-only',
    requiresSession: true,
    description: 'Returns paginated Cheesy Rewards (POTP) free-item menu for enrolled accounts.',
    sampleArgs: { page: 1 }
  },
  {
    name: 'manage-loyalty-enrollment',
    category: 'Loyalty',
    safety: 'mutating',
    requiresSession: true,
    description: 'CHECK or ENROLL the active account in Cheesy Rewards.',
    sampleArgs: { action: 'CHECK' }
  },
  {
    name: 'get-saved-addresses',
    category: 'Account',
    safety: 'read-only',
    requiresSession: true,
    description: 'Returns saved delivery addresses on the active Domino\'s account.',
    sampleArgs: {}
  },
  {
    name: 'get-recent-orders-for-reorder',
    category: 'Account',
    safety: 'read-only',
    requiresSession: true,
    description: 'Returns the account\'s last 3 orders for quick reordering.',
    sampleArgs: {}
  },
  {
    name: 'get-wallet-and-loyalty-balance',
    category: 'Wallet',
    safety: 'read-only',
    requiresSession: true,
    description: 'Returns Domino\'s Piggybank wallet balance and loyalty points.',
    sampleArgs: {}
  },
  {
    name: 'get-applicable-promos',
    category: 'Cart',
    safety: 'read-only',
    requiresSession: true,
    description: 'Returns eligible promo codes and coupons for the active cart (Admin/Engine internal use only).',
    sampleArgs: {}
  },
  {
    name: 'initialize-shopping-cart',
    category: 'Cart',
    safety: 'mutating',
    requiresSession: true,
    description: 'Creates cart with nested cartItems.cartItems[] (all 6 item fields required), string storeId/latitude/longitude, optional promoCode, applyDefaultPromo, and useWallet.',
    sampleArgs: { storeId: '<storeId>', latitude: '<lat>', longitude: '<lng>', cartItems: { cartItems: [{ skuId: '<variantSkuId>', sizeId: '2', menuType: 'MAIN', quantity: 1, toppings: [], childItems: [] }] }, applyDefaultPromo: false, useWallet: false }
  },
  {
    name: 'place-order',
    category: 'Order',
    safety: 'destructive',
    requiresSession: true,
    description: 'Places the real Domino\'s delivery order with paymentMode CASH, UPI (UPI_WALLET), or WALLET_ONLY and grandTotal.',
    sampleArgs: { paymentMode: 'UPI', price: 0 }
  },
  {
    name: 'order-status',
    category: 'Tracking',
    safety: 'read-only',
    requiresSession: true,
    description: 'Fetches current delivery status for a numeric Domino\'s order ID.',
    sampleArgs: { orderId: '<numericOrderId>' }
  },
  {
    name: 'track-live-order',
    category: 'Tracking',
    safety: 'mutating',
    requiresSession: true,
    description: 'Returns live tracking status, ETA, rider details, and live map URL for the most recent order.',
    sampleArgs: {}
  }
];

export function extractDisplayText(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val.replace(/\s+/g, ' ').trim();
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  if (Array.isArray(val)) {
    for (const entry of val) {
      const t = extractDisplayText(entry);
      if (t) return t;
    }
    return '';
  }
  if (typeof val === 'object') {
    for (const k of ['displayName', 'display_name', 'name', 'title', 'label', 'text', 'en', 'value', 'heading', 'categoryName', 'productName']) {
      if (val[k] !== undefined && val[k] !== null && typeof val[k] !== 'object') {
        const s = String(val[k]).replace(/\s+/g, ' ').trim();
        if (s) return s;
      }
    }
  }
  return '';
}

export function parseMoneyNum(v) {
  if (v === undefined || v === null || v === '' || typeof v === 'boolean') return 0;
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'object') {
    for (const k of ['finalPrice', 'offerPrice', 'sellingPrice', 'discountedPrice', 'price', 'amount', 'value', 'mrp']) {
      const nested = parseMoneyNum(v[k]);
      if (nested > 0) return nested;
    }
    return 0;
  }
  // Extract the first valid number after removing commas so "Rs. 249" -> 249 (NOT .249!)
  const cleaned = String(v).replace(/,/g, '');
  const match = cleaned.match(/\d+(?:\.\d+)?/);
  if (!match) return 0;
  const n = Number(match[0]);
  return Number.isFinite(n) ? n : 0;
}

export function normalizeDominosImageUrl(raw) {
  if (!raw) return '';
  let url = '';
  if (typeof raw === 'string') {
    url = raw.trim();
  } else if (Array.isArray(raw)) {
    for (const entry of raw) {
      const candidate = normalizeDominosImageUrl(entry);
      if (candidate) return candidate;
    }
    return '';
  } else if (typeof raw === 'object') {
    for (const k of [
      'url', 'src', 'imageUrl', 'image_url', 'imgUrl', 'mediaUrl', 'href', 'link', 'path',
      'defaultImage', 'thumbnail', 'desktopImage', 'mobileImage', 'largeImage', 'mediumImage',
      'smallImage', 'cardImage', 'image', 'assetUrl'
    ]) {
      const candidate = normalizeDominosImageUrl(raw[k]);
      if (candidate) return candidate;
    }
    return '';
  }
  if (!url || url === 'null' || url === 'undefined' || url === 'none') return '';
  if (url.startsWith('/catalog-images/') || url.startsWith('/images/')) return url;
  if (url.startsWith('data:')) return '';
  if (url.startsWith('//')) return `https:${url}`;
  if (url.startsWith('/nextgen-catalog/')) return `https://cdn.jflimages.co.in${url}`;
  if (url.startsWith('/')) return `https://cdn.jflimages.co.in${url}`;
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith('nextgen-catalog/') || /^[\w./-]+\.(jpg|jpeg|png|webp|gif)(\?.*)?$/i.test(url)) {
    return `https://cdn.jflimages.co.in/${url.replace(/^\/+/, '')}`;
  }
  return '';
}

function humanizeSlug(str) {
  const s = String(str || '').trim();
  if (!s) return '';
  // Convert ALL_CAPS_SNAKE or snake_case into Title Case
  if (/^[A-Z0-9_ -]+$/.test(s) && s.includes('_')) {
    return s
      .toLowerCase()
      .split('_')
      .filter(Boolean)
      .map((w) => (w === 'and' ? '&' : w[0].toUpperCase() + w.slice(1)))
      .join(' ');
  }
  return s;
}

export function canonicalCategory(rawCat) {
  const raw = extractDisplayText(rawCat);
  const c = humanizeSlug(raw).replace(/\s+/g, ' ').trim();
  if (!c || /^\d+$/.test(c)) return 'Menu';
  if (/^veg\s+pizzas?$/i.test(c)) return 'Veg Pizzas';
  if (/^non[-\s]*veg\s+pizzas?$/i.test(c)) return 'Non-Veg Pizzas';
  if (/^bestsellers?$|^recommended$|^best\s+sellers?$/i.test(c)) return 'Bestsellers';
  if (/^garlic\s+breads?\s*(&|and)\s*dips?$/i.test(c)) return 'Garlic Breads & Dips';
  if (/^garlic\s+breads?\s*(&|and)\s*sides?$/i.test(c)) return 'Garlic Breads & Sides';
  if (/^tacos?\s*(&|and)\s*parcels?$/i.test(c)) return 'Tacos & Parcels';
  if (/^pizza\s*mania$/i.test(c)) return 'Pizza Mania';
  if (/^beverages?\s*(&|and)\s*desserts?$/i.test(c)) return 'Beverages & Desserts';
  if (/^beverages?|^drinks?$/i.test(c)) return 'Beverages';
  if (/^desserts?$/i.test(c)) return 'Desserts';
  if (/^combos?$|^dynamic\s*combos?$|^value\s*combos?$/i.test(c)) return 'Combos';
  if (/^sides?$|^starters?$/i.test(c)) return 'Sides';
  if (/^cheese\s*burst(\s*pizzas?)?$/i.test(c)) return 'Cheese Burst Pizza';
  if (/^cheese\s*volcano$/i.test(c)) return 'Cheese Volcano';
  if (/^cheese\s*lava$/i.test(c)) return 'Cheese Lava';
  if (/^deals?$|^offers?$/i.test(c)) return 'Deals';
  if (/^new\s*launch(es)?$/i.test(c)) return 'New Launches';
  return c;
}

const CATEGORY_LIST_KEYS = [
  'categories',
  'curatedCategories',
  'categoryList',
  'subCategories',
  'subCategoryList',
  'sections',
  'menuCategories'
];

const NESTED_CONTAINER_KEYS = ['data', 'result', 'response', 'body', 'output', 'payload', 'menu', 'catalog'];

export function extractCategoryList(payload, depth = 0) {
  if (!payload || typeof payload !== 'object' || depth > 4) return [];
  if (Array.isArray(payload)) return [];
  const out = [];
  for (const key of CATEGORY_LIST_KEYS) {
    if (Array.isArray(payload[key]) && payload[key].length) {
      out.push(...payload[key]);
    }
  }
  if (out.length) return out;
  for (const nk of NESTED_CONTAINER_KEYS) {
    if (payload[nk] && typeof payload[nk] === 'object' && !Array.isArray(payload[nk])) {
      const inner = extractCategoryList(payload[nk], depth + 1);
      if (inner.length) return inner;
    }
  }
  return [];
}

export function extractList(payload, depth = 0) {
  if (!payload || depth > 5) return [];
  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && trimmed.length <= 2_000_000) {
      try {
        return extractList(JSON.parse(trimmed), depth + 1);
      } catch {
        return [];
      }
    }
    return [];
  }
  if (Array.isArray(payload)) return payload;
  if (typeof payload !== 'object') return [];

  // 1. Prefer product/item arrays first; merge sibling arrays if multiple non-empty groups exist
  const collected = [];
  const usedKeys = new Set();
  for (const key of [
    'products',
    'curatedProducts',
    'productsList',
    'productList',
    'productsData',
    'bestsellerProducts',
    'bestsellerList',
    'comboProducts',
    'comboList',
    'items',
    'itemList',
    'combos',
    'bestsellers',
    'recommendations',
    'menuItems',
    'menuList',
    'pizzas',
    'sides',
    'beverages',
    'desserts',
    'dishes',
    'offers',
    'deals',
    'skus'
  ]) {
    if (Array.isArray(payload[key]) && payload[key].length) {
      usedKeys.add(key);
      for (const el of payload[key]) {
        if (el && typeof el === 'object' && !el._catLabel && !el.categoryName && !el.category && ['pizzas', 'sides', 'beverages', 'desserts', 'combos', 'comboProducts', 'bestsellers', 'bestsellerProducts'].includes(key)) {
          collected.push({ ...el, _catLabel: humanizeSlug(key.replace(/Products$/, '')) });
        } else {
          collected.push(el);
        }
      }
    }
  }
  if (collected.length) return collected;

  // 2. Fallback generic list keys
  for (const key of ['catalog', 'menu', 'records', 'results', 'list', 'content', 'cards', 'entries', 'nodes', 'data']) {
    if (!usedKeys.has(key) && Array.isArray(payload[key]) && payload[key].length) return payload[key];
  }

  // 3. Category container arrays (when no direct product arrays exist)
  for (const key of CATEGORY_LIST_KEYS) {
    if (Array.isArray(payload[key]) && payload[key].length) return payload[key];
  }

  // 4. Recurse into known nested wrapper objects (or JSON-encoded strings)
  for (const nestedKey of NESTED_CONTAINER_KEYS) {
    const val = payload[nestedKey];
    if (val && ((typeof val === 'object' && !Array.isArray(val)) || (typeof val === 'string' && (val.trim().startsWith('{') || val.trim().startsWith('['))))) {
      const inner = extractList(val, depth + 1);
      if (inner.length) return inner;
    }
  }

  // 5. Keyed object map of category -> array of products (e.g. { "Veg Pizzas": [...], "Sides": [...] })
  const mappedOut = [];
  for (const [k, v] of Object.entries(payload)) {
    if (['error', 'errors', 'warnings', 'messages', 'actions', 'predictions', 'meta', 'pagination'].includes(k)) continue;
    if (Array.isArray(v) && v.length && v.every((x) => x && typeof x === 'object')) {
      for (const item of v) {
        mappedOut.push(item.categoryName || item.category || item._catLabel ? item : { ...item, _catLabel: humanizeSlug(k) });
      }
    }
  }
  return mappedOut;
}

/**
 * Normalizes raw JSON returned by live Domino's India MCP tools (browse-menu, get-combos, get-bestsellers)
 * into our unified real-time menu schema. Drops unavailable/unpriced items automatically and keeps
 * live image URLs routed through our SSRF-safe /api/image-proxy until captured locally.
 */
export function normalizeLiveMcpMenu({ store, rawProducts = [], rawCombos = [], rawBestsellers = [] }) {
  const bestsellerIds = new Set();
  for (const b of extractList(rawBestsellers)) {
    const id = extractDisplayText(b?.skuId || b?.sku_id || b?.id || b?.productCode || b?.code);
    if (id) bestsellerIds.add(id);
  }

  const items = [];
  const bySku = new Map();
  const removedUnavailable = [];
  const seenUnavailable = new Set();

  const proxyImage = (raw) => {
    const url = normalizeDominosImageUrl(raw);
    if (!url) return null;
    if (url.startsWith('/catalog-images/') || url.startsWith('/images/')) return url;
    return `/api/image-proxy?url=${encodeURIComponent(url)}`;
  };

  const CAT_CARD_KEYS = new Set([
    'id', 'name', 'title', 'displayName', 'label', 'image', 'imageUrl', 'image_url', 'icon', 'thumbnail',
    'count', 'productsCount', 'itemCount', 'slug', 'param', 'parentId', 'hasSubCategories', 'subCategories',
    'categoryId', 'curatedCategoryId', 'category_id', 'categoryCode', 'type', 'nodeType', 'isCategory',
    'isActive', 'available', '_catLabel', '_paramHint', 'sequence', 'sortOrder', 'order', 'description', 'subtitle'
  ]);

  const NON_VEG_HINT_RE = /\b(non[-\s]*veg|chicken|pepperoni|keema|mutton|prawn|fish|salami|meat|egg|sausage|barbeque chicken|tikka chicken|bbq chicken)\b/i;

  const firstPosNum = (...vals) => {
    for (const v of vals) {
      const n = parseMoneyNum(v);
      if (n > 0) return Math.round(n * 100) / 100;
    }
    return 0;
  };

  const resolvePricePair = (obj = {}, fallbackObj = null) => {
    const selling = firstPosNum(
      obj.finalPrice,
      obj.final_price,
      obj.offerPrice,
      obj.offer_price,
      obj.discountedPrice,
      obj.discounted_price,
      obj.sellingPrice,
      obj.selling_price,
      obj.price,
      obj.unitPrice,
      obj.unit_price,
      obj.displayPrice,
      obj.display_price,
      obj.netPrice,
      obj.net_price,
      obj.effectivePrice,
      obj.comboPrice,
      obj.combo_price,
      obj.rate,
      obj.cost,
      obj.pricing?.finalPrice,
      obj.pricing?.offerPrice,
      obj.pricing?.sellingPrice,
      obj.pricing?.price,
      obj.priceInfo?.offerPrice,
      obj.priceInfo?.sellingPrice,
      obj.priceInfo?.price,
      obj.priceDetails?.offerPrice,
      obj.priceDetails?.sellingPrice,
      obj.priceDetails?.finalPrice,
      obj.priceDetails?.price,
      obj.priceBreakup?.finalPrice,
      obj.priceBreakup?.sellingPrice,
      obj.priceBreakup?.price,
      obj.basePrice,
      obj.base_price,
      obj.minPrice,
      obj.startingPrice,
      obj.startingFrom,
      obj.amount,
      fallbackObj?.finalPrice,
      fallbackObj?.offerPrice,
      fallbackObj?.sellingPrice,
      fallbackObj?.price,
      fallbackObj?.basePrice
    );
    const explicitMrp = firstPosNum(
      obj.mrp,
      obj.mrpPrice,
      obj.mrp_price,
      obj.originalPrice,
      obj.original_price,
      obj.listPrice,
      obj.list_price,
      obj.regularPrice,
      obj.strikePrice,
      obj.strikethroughPrice,
      obj.actualPrice,
      obj.pricing?.mrp,
      obj.pricing?.originalPrice,
      obj.pricing?.listPrice,
      obj.priceInfo?.mrp,
      obj.priceInfo?.originalPrice,
      obj.priceDetails?.mrp,
      obj.priceDetails?.originalPrice,
      obj.priceBreakup?.mrp,
      obj.basePrice,
      fallbackObj?.mrp,
      fallbackObj?.originalPrice,
      fallbackObj?.listPrice
    );
    const mrp = explicitMrp > selling && selling > 0 ? explicitMrp : selling;
    const hasDiscount = Boolean(selling > 0 && mrp > selling);
    const discountAmount = hasDiscount ? Math.round((mrp - selling) * 100) / 100 : 0;
    const discountPercent = hasDiscount ? Math.round(((mrp - selling) / mrp) * 100) : 0;
    return { price: selling, mrp, hasDiscount, discountAmount, discountPercent };
  };

  const normalizeCrusts = (arr, rawObj = null) => {
    const src = Array.isArray(arr) && arr.length ? arr : [];
    if (src.length) {
      return src
        .map((c) => {
          if (typeof c === 'string') return { name: c.trim(), price: 0, skuId: null };
          const price = firstPosNum(c.price, c.surcharge, c.extraPrice, c.additionalPrice, c.finalPrice, 0);
          const cName = extractDisplayText(c.name || c.crustName || c.crust_name || c.label || c.title) || 'Standard';
          const cSku = extractDisplayText(c.skuId || c.sku_id);
          const cSizeId = extractDisplayText(c.sizeId || c.size_id);
          return {
            name: cName,
            price,
            ...(cSku ? { skuId: cSku } : {}),
            ...(cSizeId ? { sizeId: cSizeId } : {})
          };
        })
        .filter((c) => c.name);
    }
    if (rawObj && (rawObj.defaultCrust || rawObj.crustName || rawObj.crust_name)) {
      const nm = extractDisplayText(rawObj.defaultCrust || rawObj.crustName || rawObj.crust_name);
      if (nm) return [{ name: nm, price: 0 }];
    }
    return [];
  };

  const normalizeToppings = (rawObj = {}) => {
    const src =
      (Array.isArray(rawObj.toppings) && rawObj.toppings.length && rawObj.toppings) ||
      (Array.isArray(rawObj.extraToppings) && rawObj.extraToppings.length && rawObj.extraToppings) ||
      (Array.isArray(rawObj.toppingOptions) && rawObj.toppingOptions.length && rawObj.toppingOptions) ||
      (Array.isArray(rawObj.addons) && rawObj.addons.length && rawObj.addons) ||
      (Array.isArray(rawObj.addOns) && rawObj.addOns.length && rawObj.addOns) ||
      [];
    const seenTop = new Set();
    const out = [];
    for (const t of src) {
      if (!t || typeof t !== 'object') continue;
      const tid = extractDisplayText(t.skuId || t.sku_id || t.toppingId || t.id || t.code);
      const tName = extractDisplayText(t.name || t.toppingName || t.title || t.label) || tid;
      if (!tid || !tName || seenTop.has(tid)) continue;
      seenTop.add(tid);
      const pair = resolvePricePair(t);
      const isVeg =
        typeof t.isVeg === 'boolean'
          ? t.isVeg
          : typeof t.veg === 'boolean'
          ? t.veg
          : !NON_VEG_HINT_RE.test(`${extractDisplayText(t.type)} ${extractDisplayText(t.foodType)} ${tName}`);
      out.push({
        skuId: tid,
        name: tName,
        price: pair.price,
        mrp: pair.mrp,
        isVeg,
        group: extractDisplayText(t.group || t.category) || (isVeg ? 'Veg Toppings' : 'Non-Veg Toppings')
      });
    }
    return out;
  };

  const normalizeComboGroups = (rawObj = {}) => {
    const src =
      (Array.isArray(rawObj.comboGroups) && rawObj.comboGroups.length && rawObj.comboGroups) ||
      (Array.isArray(rawObj.groups) && rawObj.groups.length && rawObj.groups) ||
      (Array.isArray(rawObj.childGroups) && rawObj.childGroups.length && rawObj.childGroups) ||
      (Array.isArray(rawObj.productGroups) && rawObj.productGroups.length && rawObj.productGroups) ||
      [];
    const out = [];
    for (const g of src) {
      if (!g || typeof g !== 'object') continue;
      const gid = extractDisplayText(g.groupId || g.group_id || g.id || g.code || g.name);
      const rawOpts = Array.isArray(g.items) ? g.items : Array.isArray(g.products) ? g.products : Array.isArray(g.options) ? g.options : [];
      if (!gid || !rawOpts.length) continue;
      const options = rawOpts
        .map((o) => {
          if (!o || typeof o !== 'object') return null;
          const oid = extractDisplayText(o.skuId || o.sku_id || o.productId || o.id || o.code);
          const oname = extractDisplayText(o.name || o.title || o.productName || o.itemName || o.label) || oid;
          if (!oid || !oname) return null;
          const rawOptImg = normalizeDominosImageUrl(o.image || o.imageUrl || o.image_url || o.thumbnail || o.media || o.images || '');
          return {
            skuId: oid,
            name: oname,
            price: firstPosNum(o.extraPrice, o.priceDelta, o.surcharge, o.price, 0),
            isVeg: typeof o.isVeg === 'boolean' ? o.isVeg : !NON_VEG_HINT_RE.test(oname),
            image: proxyImage(rawOptImg),
            rawImageUrl: rawOptImg || null
          };
        })
        .filter(Boolean);
      if (!options.length) continue;
      out.push({
        groupId: gid,
        name: extractDisplayText(g.name || g.title || g.label) || gid,
        minSelect: Math.max(0, Number(g.minSelect ?? g.min ?? 1) || 1),
        maxSelect: Math.max(1, Number(g.maxSelect ?? g.max ?? 1) || 1),
        options
      });
    }
    return out;
  };

  const extractBestName = (raw, fallbackId = '') => {
    const candidates = [
      raw.name,
      raw.productName,
      raw.product_name,
      raw.itemName,
      raw.item_name,
      raw.displayName,
      raw.display_name,
      raw.comboName,
      raw.combo_name,
      raw.menuItemName,
      raw.fullName,
      raw.shortName,
      raw.title,
      raw.heading,
      raw.label,
      raw.product?.name,
      raw.details?.name,
      raw.info?.name
    ];
    for (const c of candidates) {
      const txt = extractDisplayText(c);
      if (txt && txt.toLowerCase() !== 'null' && txt.toLowerCase() !== 'undefined') return txt;
    }
    return humanizeSlug(fallbackId) || fallbackId;
  };

  const extractBestCategory = (raw, categoryDefault = 'Menu') => {
    const candidates = [
      raw.categoryName,
      raw.category_name,
      raw.catName,
      raw.curatedCategoryName,
      raw.category,
      raw.subCategoryName,
      raw.subCategory,
      raw.sectionName,
      raw.section,
      raw.groupName,
      raw.parentCategory,
      raw.productCategory,
      raw.menuCategory,
      raw._catLabel,
      categoryDefault
    ];
    for (const c of candidates) {
      const txt = extractDisplayText(c);
      if (!txt || /^\d+$/.test(txt)) continue;
      const canon = canonicalCategory(txt);
      if (canon && canon !== 'Menu') return canon;
    }
    return canonicalCategory(categoryDefault);
  };

  const extractBestImage = (raw) => {
    const candidates = [
      raw.image,
      raw.imageUrl,
      raw.image_url,
      raw.imgUrl,
      raw.productImageUrl,
      raw.productImage,
      raw.itemImage,
      raw.thumbnail,
      raw.mediaUrl,
      raw.media,
      raw.images,
      raw.imageUrls,
      raw.defaultImage,
      raw.mobileImage,
      raw.desktopImage,
      raw.cardImage,
      raw.heroImage,
      raw.largeImage,
      raw.mediumImage,
      raw.smallImage,
      raw.imageLink,
      raw.imagePath,
      raw.imgPath,
      raw.bannerUrl,
      raw.bannerImage,
      raw.assetUrl,
      raw.assets,
      raw.mediaDetails,
      raw.photo,
      raw.pic,
      raw.img,
      raw.icon,
      Array.isArray(raw.sizes) ? raw.sizes.find((s) => s?.image || s?.imageUrl)?.image || raw.sizes.find((s) => s?.imageUrl)?.imageUrl : '',
      Array.isArray(raw.variants) ? raw.variants.find((s) => s?.image || s?.imageUrl)?.image || raw.variants.find((s) => s?.imageUrl)?.imageUrl : ''
    ];
    for (const c of candidates) {
      const u = normalizeDominosImageUrl(c);
      if (u) return u;
    }
    return '';
  };

  const isGenericCategory = (cat) => !cat || cat === 'Menu' || cat === 'Bestsellers' || /^\d+$/.test(String(cat));

  const pushEntry = (inputRaw, menuTypeDefault = 'MAIN', categoryDefault = 'Menu') => {
    if (!inputRaw || typeof inputRaw !== 'object') return;
    // Unwrap { product: { skuId, name, price, ... } } container objects when outer shell only wraps product
    let raw = inputRaw;
    if (
      !resolvePricePair(raw).price &&
      !raw.skuId && !raw.sku_id &&
      raw.product && typeof raw.product === 'object' && !Array.isArray(raw.product)
    ) {
      raw = {
        ...raw.product,
        ...(raw._catLabel && !raw.product._catLabel ? { _catLabel: raw._catLabel } : {}),
        ...(raw.categoryName && !raw.product.categoryName ? { categoryName: raw.categoryName } : {})
      };
    }

    // Recursively unwrap category/subCategory container nodes that hold nested product arrays
    const rawPricePair = resolvePricePair(raw);
    const hasOwnPrice = rawPricePair.price > 0;
    if (!hasOwnPrice) {
      let unwrappedAny = false;
      for (const childKey of ['products', 'curatedProducts', 'productsList', 'productList', 'items', 'subCategories', 'comboProducts', 'bestsellerProducts']) {
        if (Array.isArray(raw[childKey]) && raw[childKey].length) {
          unwrappedAny = true;
          const parentCat = extractBestCategory(raw, categoryDefault);
          for (const child of raw[childKey]) {
            pushEntry(child, menuTypeDefault, parentCat);
          }
        }
      }
      if (unwrappedAny) return;
    }

    const skuId = extractDisplayText(
      raw.skuId || raw.sku_id || raw.sku || raw.comboId || raw.combo_id || raw.itemId || raw.item_id ||
      raw.productId || raw.product_id || raw.id || raw.productCode || raw.code || raw.name
    );
    if (!skuId) return;

    const name = extractBestName(raw, skuId);
    const rawSizes = Array.isArray(raw.sizes)
      ? raw.sizes
      : Array.isArray(raw.skuSizes)
      ? raw.skuSizes
      : Array.isArray(raw.variants)
      ? raw.variants
      : Array.isArray(raw.options)
      ? raw.options
      : [];

    const splitSizeAndCrust = (rawObj, fallbackLabel = '') => {
      const explicitSize = extractDisplayText(rawObj.sizeName || rawObj.size_name || rawObj.size || rawObj.defaultSize);
      const explicitCrust = extractDisplayText(rawObj.crustName || rawObj.crust_name || rawObj.crustType || rawObj.baseName || rawObj.base || rawObj.crust);
      if (explicitSize || explicitCrust) {
        return { sizeLabel: explicitSize || fallbackLabel || 'Standard', crustLabel: explicitCrust };
      }
      const combined = extractDisplayText(rawObj.name || rawObj.title || rawObj.label) || fallbackLabel;
      const dashMatch = combined.match(/^(Regular|Medium|Large|Personal|Small|Giant|Big|Single|Serves\s*\d+)\s*[-–|/:]\s*(.+)$/i);
      if (dashMatch) return { sizeLabel: dashMatch[1].trim(), crustLabel: dashMatch[2].trim() };
      const parenMatch = combined.match(/^(Regular|Medium|Large|Personal|Small|Giant)\s*\(([^)]+)\)$/i);
      if (parenMatch) return { sizeLabel: parenMatch[1].trim(), crustLabel: parenMatch[2].trim() };
      return { sizeLabel: combined || fallbackLabel || 'Standard', crustLabel: '' };
    };

    const rawSizesList = rawSizes
      .map((s, idx) => {
        if (!s || typeof s !== 'object') return null;
        const sp = resolvePricePair(s, raw);
        if (sp.price <= 0) return null;
        const { sizeLabel, crustLabel } = splitSizeAndCrust(s, `Option ${idx + 1}`);
        const sizeCrusts = normalizeCrusts(s.crusts || s.crustOptions || s.bases, s);
        const sSku = extractDisplayText(s.skuId || s.sku_id || s.sku);
        return {
          sizeId: s.sizeId ?? s.size_id ?? s.id ?? idx + 1,
          ...(sSku ? { skuId: sSku } : {}),
          name: sizeLabel,
          crustLabel,
          price: sp.price,
          mrp: sp.mrp,
          hasDiscount: sp.hasDiscount,
          discountAmount: sp.discountAmount,
          discountPercent: sp.discountPercent,
          crusts: sizeCrusts.length ? sizeCrusts : null
        };
      })
      .filter(Boolean);

    // Group flat variants that share the same sizeName with distinct crustLabel (e.g. Medium + Hand Tossed / Cheese Burst)
    const hasGroupedCrusts =
      rawSizesList.length > 1 &&
      rawSizesList.every((v) => Boolean(v.crustLabel) && !v.crusts) &&
      new Set(rawSizesList.map((v) => v.name.toLowerCase())).size < rawSizesList.length;

    let sizes;
    if (hasGroupedCrusts) {
      const bySize = new Map();
      for (const v of rawSizesList) {
        const k = v.name.toLowerCase();
        if (!bySize.has(k)) bySize.set(k, []);
        bySize.get(k).push(v);
      }
      sizes = [...bySize.values()].map((variants) => {
        const cheapest = [...variants].sort((a, b) => a.price - b.price)[0];
        const nestedCrusts = variants.map((v) => ({
          name: v.crustLabel,
          price: Math.max(0, Math.round((v.price - cheapest.price) * 100) / 100),
          mrpDelta: Math.max(0, Math.round((v.mrp - cheapest.mrp) * 100) / 100),
          absolutePrice: v.price,
          absoluteMrp: v.mrp,
          skuId: v.skuId || null,
          sizeId: String(v.sizeId)
        }));
        return {
          sizeId: cheapest.sizeId,
          ...(cheapest.skuId ? { skuId: cheapest.skuId } : {}),
          name: cheapest.name,
          price: cheapest.price,
          mrp: cheapest.mrp,
          hasDiscount: cheapest.hasDiscount,
          discountAmount: cheapest.discountAmount,
          discountPercent: cheapest.discountPercent,
          crusts: nestedCrusts
        };
      });
    } else {
      sizes = rawSizesList.map(({ crustLabel, ...rest }) => ({
        ...rest,
        ...(crustLabel ? { crustName: crustLabel } : {})
      }));
    }

    const defaultSizeLabel = extractDisplayText(raw.sizeName || raw.size_name || raw.size || raw.defaultSize) || 'Standard';
    const finalSizes = sizes.length
      ? sizes
      : rawPricePair.price > 0
      ? [
          {
            sizeId: Number(raw.sizeId || raw.size_id || raw.defaultSize?.id || 2),
            name: defaultSizeLabel,
            price: rawPricePair.price,
            mrp: rawPricePair.mrp,
            hasDiscount: rawPricePair.hasDiscount,
            discountAmount: rawPricePair.discountAmount,
            discountPercent: rawPricePair.discountPercent,
            crusts: null
          }
        ]
      : [];

    // Do NOT count curated/numeric category navigation cards as "unavailable items"
    const rawKeys = Object.keys(raw);
    const isPureCategoryCard =
      !finalSizes.length &&
      !raw.skuId && !raw.sku_id && raw.isVeg === undefined && raw.veg === undefined &&
      raw.id !== undefined && (raw.name !== undefined || raw.title !== undefined || raw.displayName !== undefined) &&
      rawKeys.length <= 10 && rawKeys.every((k) => CAT_CARD_KEYS.has(k));

    const isCatNav =
      !finalSizes.length &&
      (isPureCategoryCard ||
        Boolean(raw.curatedCategoryId || raw.categoryId || raw.category_id || raw.categoryCode || raw.isCategory) ||
        String(raw.type || raw.nodeType || '').toUpperCase() === 'CATEGORY' ||
        /^(BESTSELLERS?|VEG_PIZZAS?|NON_VEG_PIZZAS?|GARLIC_BREADS?_SIDES|GARLIC_BREADS?_DIPS|GARLIC_BREADS?|TACOS?_PARCELS?|BEVERAGES?_DESSERTS|BEVERAGES?|DESSERTS?|SIDES|SEE_MORE|SHOW_ALL|MORE|VIEW_ALL|COMBOS?|PIZZA_MANIA|MEALS|PASTA|BURGERS|CHICKEN|WINGS|DIPS|CRUSTS|OFFERS|DEALS|VALUE_MEALS|FEASTS|LUNCH|NEW_LAUNCHES?)$/i.test(skuId) ||
        /^(show\s*all\s*categories|see\s*more|view\s*all|all\s*categories)$/i.test(name));
    if (isCatNav) return;

    const rawImg = extractBestImage(raw);
    const resolvedCategory = extractBestCategory(raw, categoryDefault);
    const desc = extractDisplayText(raw.description || raw.shortDescription || raw.shortDesc || raw.desc || raw.subtitle).slice(0, 260);
    const crusts = normalizeCrusts(raw.crusts || raw.crustOptions, raw);
    const toppings = normalizeToppings(raw);
    const comboGroups = normalizeComboGroups(raw);

    // If this SKU was already ingested, enrich/merge missing details (better category, real name, image, description, bestseller flag)
    if (bySku.has(skuId)) {
      const existing = bySku.get(skuId);
      if (isGenericCategory(existing.category) && !isGenericCategory(resolvedCategory)) {
        existing.category = resolvedCategory;
      }
      if (existing.name === existing.skuId && name && name !== skuId) {
        existing.name = name;
      }
      if (!existing.rawImageUrl && rawImg) {
        existing.rawImageUrl = rawImg;
        existing.image = proxyImage(rawImg);
      }
      if (!existing.description && desc) existing.description = desc;
      if (!existing.toppings?.length && toppings.length) existing.toppings = toppings;
      if (!existing.crusts?.length && crusts.length) existing.crusts = crusts;
      if (!existing.comboGroups?.length && comboGroups.length) existing.comboGroups = comboGroups;
      if (bestsellerIds.has(skuId) || resolvedCategory === 'Bestsellers' || raw.isBestseller) {
        existing.isBestseller = true;
      }
      if (finalSizes.length > (existing.sizes?.length || 0)) {
        existing.sizes = finalSizes;
        const lowest = [...finalSizes].sort((a, b) => a.price - b.price)[0];
        existing.basePrice = lowest.price;
        existing.baseMrp = lowest.mrp >= lowest.price ? lowest.mrp : lowest.price;
        existing.mrp = existing.baseMrp;
        existing.hasDiscount = Boolean(existing.baseMrp > existing.basePrice || finalSizes.some((s) => s.hasDiscount));
        existing.discountAmount = existing.baseMrp > existing.basePrice ? Math.round((existing.baseMrp - existing.basePrice) * 100) / 100 : 0;
        existing.discountPercent = existing.baseMrp > existing.basePrice ? Math.round(((existing.baseMrp - existing.basePrice) / existing.baseMrp) * 100) : 0;
        existing.maxDiscountPercent = Math.max(existing.discountPercent, ...finalSizes.map((s) => s.discountPercent || 0));
      } else if (finalSizes.length) {
        const lowest = [...finalSizes].sort((a, b) => a.price - b.price)[0];
        if (lowest.mrp > existing.baseMrp && lowest.price <= existing.basePrice) {
          existing.baseMrp = lowest.mrp;
          existing.mrp = lowest.mrp;
          existing.hasDiscount = Boolean(existing.baseMrp > existing.basePrice || finalSizes.some((s) => s.hasDiscount));
          existing.discountAmount = existing.baseMrp > existing.basePrice ? Math.round((existing.baseMrp - existing.basePrice) * 100) / 100 : 0;
          existing.discountPercent = existing.baseMrp > existing.basePrice ? Math.round(((existing.baseMrp - existing.basePrice) / existing.baseMrp) * 100) : 0;
          existing.maxDiscountPercent = Math.max(existing.discountPercent, existing.maxDiscountPercent || 0, ...finalSizes.map((s) => s.discountPercent || 0));
        }
      }
      return;
    }

    const unavailableFlag =
      raw.available === false ||
      raw.availability === false ||
      raw.isAvailable === false ||
      raw.isActive === false ||
      raw.inStock === false ||
      raw.in_stock === false ||
      raw.outOfStock === true ||
      raw.out_of_stock === true ||
      String(raw.status || '').toUpperCase() === 'UNAVAILABLE' ||
      String(raw.status || '').toUpperCase() === 'OUT_OF_STOCK' ||
      String(raw.status || '').toUpperCase() === 'INACTIVE';

    if (unavailableFlag) {
      if (!seenUnavailable.has(skuId)) {
        seenUnavailable.add(skuId);
        removedUnavailable.push({ skuId, name, reason: `Unavailable at store ${store?.storeId || ''}` });
      }
      return;
    }

    if (!finalSizes.length) {
      if (!seenUnavailable.has(skuId)) {
        seenUnavailable.add(skuId);
        removedUnavailable.push({ skuId, name, reason: 'No active price returned by store' });
      }
      return;
    }

    const vegHintStr = `${extractDisplayText(raw.type)} ${extractDisplayText(raw.foodType)} ${resolvedCategory} ${categoryDefault || ''} ${name}`;
    const isVeg =
      typeof raw.isVeg === 'boolean'
        ? raw.isVeg
        : typeof raw.veg === 'boolean'
        ? raw.veg
        : String(raw.foodType || raw.type || '').toUpperCase() === 'VEG'
        ? true
        : NON_VEG_HINT_RE.test(vegHintStr)
        ? false
        : true;

    // Pick lowest-priced size for card display price + matching MRP (never mismatch MRP from a larger size!)
    const lowestSize = [...finalSizes].sort((a, b) => a.price - b.price)[0];
    const basePrice = lowestSize.price;
    const baseMrp = lowestSize.mrp >= basePrice ? lowestSize.mrp : basePrice;
    const hasDiscount = Boolean(baseMrp > basePrice || finalSizes.some((s) => s.hasDiscount));
    const discountAmount = baseMrp > basePrice ? Math.round((baseMrp - basePrice) * 100) / 100 : 0;
    const discountPercent = baseMrp > basePrice ? Math.round(((baseMrp - basePrice) / baseMrp) * 100) : 0;
    const maxDiscountPercent = Math.max(discountPercent, ...finalSizes.map((s) => s.discountPercent || 0));

    const entry = {
      skuId,
      name,
      category: resolvedCategory,
      menuType: String(raw.menuType || menuTypeDefault),
      isVeg,
      isBestseller: Boolean(raw.isBestseller || bestsellerIds.has(skuId) || resolvedCategory === 'Bestsellers'),
      description: desc,
      image: proxyImage(rawImg),
      rawImageUrl: rawImg || null,
      basePrice,
      baseMrp,
      mrp: baseMrp,
      hasDiscount,
      isDiscounted: hasDiscount,
      discountAmount,
      discountPercent,
      maxDiscountPercent,
      sizes: finalSizes,
      crusts,
      toppings,
      comboGroups,
      available: true,
      storeId: store?.storeId || '',
      source: 'live_mcp'
    };
    bySku.set(skuId, entry);
    items.push(entry);
  };

  for (const p of extractList(rawProducts)) pushEntry(p, 'MAIN', extractBestCategory(p, 'Menu'));
  for (const c of extractList(rawCombos)) pushEntry(c, 'DYNAMIC_COMBO', extractBestCategory(c, 'Combos'));
  for (const b of extractList(rawBestsellers)) pushEntry(b, 'MAIN', extractBestCategory(b, 'Bestsellers'));

  const CAT_ORDER = [
    'Bestsellers',
    'Veg Pizzas',
    'Non-Veg Pizzas',
    'Cheese Burst Pizza',
    'Cheese Volcano',
    'Cheese Lava',
    'Pizza Mania',
    'Garlic Breads & Dips',
    'Garlic Breads & Sides',
    'Tacos & Parcels',
    'Combos',
    'Deals',
    'Meals Under 99',
    'Lunch Feast',
    'New Launches',
    'Big Big Pizza',
    'Paneer Maxxx',
    'Chicken Maxxx',
    'Chicken Feast',
    'Sides',
    'Beverages',
    'Desserts',
    'Beverages & Desserts'
  ];
  const orderIdx = (cat) => {
    const i = CAT_ORDER.findIndex((x) => x.toLowerCase() === String(cat).toLowerCase());
    return i === -1 ? (cat === 'Menu' ? 1000 : 999) : i;
  };
  const categories = [...new Set(items.map((i) => i.category).filter(Boolean))].sort((a, b) => orderIdx(a) - orderIdx(b) || a.localeCompare(b));
  const discountedCount = items.filter((i) => i.hasDiscount).length;
  const nonDiscountedCount = items.length - discountedCount;
  return {
    source: 'live_mcp',
    store,
    syncedAt: new Date().toISOString(),
    ttlSeconds: 180,
    items,
    removedUnavailable,
    categories,
    discountedCount,
    nonDiscountedCount,
    notice: `Synced ${items.length} live available items (${discountedCount} discounted, ${nonDiscountedCount} regular, ${removedUnavailable.length} unavailable removed) from Domino's India MCP.`
  };
}
