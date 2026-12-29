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
    description: 'Creates cart with skuId, quantity, sizeId, menuType (MAIN/LOYALTY/DYNAMIC_COMBO), optional promoCode, applyDefaultPromo, and useWallet.',
    sampleArgs: { items: [{ skuId: '<skuId>', quantity: 1, sizeId: 2, menuType: 'MAIN' }], applyDefaultPromo: false, useWallet: false }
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

export function extractList(payload) {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  if (typeof payload === 'object') {
    for (const key of [
      'products',
      'curatedProducts',
      'productsList',
      'productsData',
      'bestsellerProducts',
      'comboProducts',
      'items',
      'combos',
      'bestsellers',
      'menu',
      'menuItems',
      'catalog',
      'records',
      'data',
      'results',
      'list',
      'content',
      'categories',
      'curatedCategories',
      'categoryList',
      'subCategories'
    ]) {
      if (Array.isArray(payload[key]) && payload[key].length) return payload[key];
    }
    for (const nestedKey of ['data', 'result', 'response', 'body', 'output', 'payload', 'menu', 'catalog']) {
      if (payload[nestedKey] && typeof payload[nestedKey] === 'object') {
        const inner = extractList(payload[nestedKey]);
        if (inner.length) return inner;
      }
    }
  }
  return [];
}

/**
 * Normalizes raw JSON returned by live Domino's India MCP tools (browse-menu, get-combos, get-bestsellers)
 * into our unified real-time menu schema. Drops unavailable/unpriced items automatically and keeps
 * live image URLs routed through our SSRF-safe /api/image-proxy until captured locally.
 */
export function normalizeLiveMcpMenu({ store, rawProducts = [], rawCombos = [], rawBestsellers = [] }) {
  const bestsellerIds = new Set();
  for (const b of extractList(rawBestsellers)) {
    const id = b?.skuId || b?.id || b?.productCode || b?.code;
    if (id) bestsellerIds.add(String(id));
  }

  const items = [];
  const removedUnavailable = [];
  const seen = new Set();

  const normalizeDominosImageUrl = (raw) => {
    if (!raw) return '';
    let url = typeof raw === 'string' ? raw.trim() : typeof raw === 'object' ? String(raw.url || raw.src || raw.imageUrl || '').trim() : '';
    if (!url) return '';
    if (url.startsWith('/catalog-images/') || url.startsWith('/images/')) return url;
    if (url.startsWith('//')) return `https:${url}`;
    if (url.startsWith('/nextgen-catalog/')) return `https://cdn.jflimages.co.in${url}`;
    if (url.startsWith('/')) return `https://cdn.jflimages.co.in${url}`;
    if (/^https?:\/\//i.test(url)) return url;
    if (url.startsWith('nextgen-catalog/') || /^[\w.-]+\.(jpg|jpeg|png|webp|gif)$/i.test(url)) {
      return `https://cdn.jflimages.co.in/${url.replace(/^\/+/, '')}`;
    }
    return '';
  };

  const proxyImage = (raw) => {
    const url = normalizeDominosImageUrl(raw);
    if (!url) return null;
    if (url.startsWith('/catalog-images/') || url.startsWith('/images/')) return url;
    return `/api/image-proxy?url=${encodeURIComponent(url)}`;
  };

  const toNum = (v) => {
    if (v === undefined || v === null || v === '') return 0;
    const cleaned = typeof v === 'string' ? v.replace(/[^\d.]/g, '') : v;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : 0;
  };

  const canonicalCategory = (rawCat) => {
    const c = String(rawCat || '').replace(/\s+/g, ' ').trim();
    if (!c) return 'Menu';
    if (/^veg\s+pizzas?$/i.test(c)) return 'Veg Pizzas';
    if (/^non[-\s]*veg\s+pizzas?$/i.test(c)) return 'Non-Veg Pizzas';
    if (/^bestsellers?$|^recommended$/i.test(c)) return 'Bestsellers';
    if (/^garlic\s+breads?\s*(&|and)\s*dips?$/i.test(c)) return 'Garlic Breads & Dips';
    if (/^garlic\s+breads?\s*(&|and)\s*sides?$/i.test(c)) return 'Garlic Breads & Sides';
    if (/^tacos?\s*(&|and)\s*parcels?$/i.test(c)) return 'Tacos & Parcels';
    if (/^pizza\s*mania$/i.test(c)) return 'Pizza Mania';
    if (/^beverages?$/i.test(c)) return 'Beverages';
    if (/^desserts?$/i.test(c)) return 'Desserts';
    if (/^combos?$/i.test(c)) return 'Combos';
    return c;
  };

  const CAT_CARD_KEYS = new Set([
    'id', 'name', 'title', 'displayName', 'image', 'imageUrl', 'image_url', 'count', 'slug', 'param',
    'categoryId', 'curatedCategoryId', 'category_id', 'categoryCode', 'type', 'nodeType', 'isCategory',
    '_catLabel', '_paramHint', 'sequence', 'sortOrder', 'order', 'description', 'subtitle'
  ]);

  const NON_VEG_HINT_RE = /\b(non[-\s]*veg|chicken|pepperoni|keema|mutton|prawn|fish|salami|meat|egg|sausage|barbeque chicken|tikka chicken|bbq chicken)\b/i;

  const pushEntry = (raw, menuTypeDefault = 'MAIN', categoryDefault = 'Menu') => {
    if (!raw || typeof raw !== 'object') return;
    // Recursively unwrap category/subCategory container nodes that hold nested product arrays
    const hasOwnPrice = Boolean(
      toNum(
        raw.price ?? raw.sellingPrice ?? raw.finalPrice ?? raw.offerPrice ?? raw.basePrice ??
        raw.mrp ?? raw.minPrice ?? raw.startingPrice ?? raw.comboPrice ?? raw.discountedPrice ??
        raw.displayPrice ?? raw.netPrice ?? raw.effectivePrice ??
        raw.pricing?.price ?? raw.pricing?.finalPrice ?? raw.pricing?.sellingPrice ??
        raw.priceInfo?.price ?? raw.amount ?? 0
      ) > 0
    );
    if (!hasOwnPrice) {
      for (const childKey of ['products', 'curatedProducts', 'productsList', 'items', 'subCategories', 'comboProducts', 'bestsellerProducts']) {
        if (Array.isArray(raw[childKey]) && raw[childKey].length) {
          for (const child of raw[childKey]) {
            pushEntry(child, menuTypeDefault, raw.name || raw.categoryName || raw.title || categoryDefault);
          }
          return;
        }
      }
    }

    const skuId = String(raw.skuId || raw.sku_id || raw.sku || raw.comboId || raw.combo_id || raw.itemId || raw.productId || raw.product_id || raw.id || raw.productCode || raw.code || raw.name || '').trim();
    if (!skuId || seen.has(skuId)) return;

    const name = String(raw.name || raw.productName || raw.title || raw.displayName || skuId).trim();
    const rawSizes = Array.isArray(raw.sizes)
      ? raw.sizes
      : Array.isArray(raw.skuSizes)
      ? raw.skuSizes
      : Array.isArray(raw.variants)
      ? raw.variants
      : Array.isArray(raw.options)
      ? raw.options
      : [];
    const sizes = rawSizes
      .map((s, idx) => ({
        sizeId: s.sizeId ?? s.size_id ?? s.id ?? idx + 1,
        ...(s.skuId || s.sku_id ? { skuId: String(s.skuId || s.sku_id) } : {}),
        name: String(s.name || s.sizeName || s.label || `Option ${idx + 1}`),
        price: toNum(s.price ?? s.sellingPrice ?? s.finalPrice ?? s.offerPrice ?? s.discountedPrice ?? s.mrp ?? s.amount ?? raw.price ?? 0),
        crusts: Array.isArray(s.crusts) ? s.crusts : null
      }))
      .filter((s) => s.price > 0);

    const fallbackPrice = toNum(
      raw.price ?? raw.sellingPrice ?? raw.finalPrice ?? raw.offerPrice ?? raw.basePrice ??
      raw.mrp ?? raw.minPrice ?? raw.startingPrice ?? raw.comboPrice ?? raw.discountedPrice ??
      raw.displayPrice ?? raw.netPrice ?? raw.effectivePrice ??
      raw.pricing?.price ?? raw.pricing?.finalPrice ?? raw.pricing?.sellingPrice ??
      raw.priceInfo?.price ?? raw.amount ?? 0
    );
    const defaultSizeLabel = String(raw.sizeName || raw.size || raw.defaultSize?.name || raw.defaultSize || 'Standard').trim() || 'Standard';
    const finalSizes = sizes.length
      ? sizes
      : fallbackPrice > 0
      ? [{ sizeId: Number(raw.sizeId || raw.size_id || raw.defaultSize?.id || 2), name: defaultSizeLabel, price: fallbackPrice, crusts: null }]
      : [];

    // Do NOT count curated/numeric category navigation cards as "unavailable items"
    const rawKeys = Object.keys(raw);
    const isPureCategoryCard =
      !finalSizes.length &&
      !raw.skuId && !raw.sku_id && !raw.isVeg && raw.isVeg !== false && raw.veg === undefined &&
      raw.id !== undefined && raw.name !== undefined &&
      rawKeys.length <= 7 && rawKeys.every((k) => CAT_CARD_KEYS.has(k));

    const isCatNav =
      !finalSizes.length &&
      (isPureCategoryCard ||
        Boolean(raw.curatedCategoryId || raw.categoryId || raw.category_id || raw.categoryCode || raw.isCategory) ||
        String(raw.type || raw.nodeType || '').toUpperCase() === 'CATEGORY' ||
        /^(BESTSELLERS?|VEG_PIZZAS?|NON_VEG_PIZZAS?|GARLIC_BREADS?_SIDES|GARLIC_BREADS?_DIPS|GARLIC_BREADS?|TACOS?_PARCELS?|BEVERAGES?_DESSERTS|BEVERAGES?|DESSERTS?|SIDES|SEE_MORE|SHOW_ALL|MORE|VIEW_ALL|COMBOS?|PIZZA_MANIA|MEALS|PASTA|BURGERS|CHICKEN|WINGS|DIPS|CRUSTS|OFFERS|DEALS|VALUE_MEALS|FEASTS|LUNCH|NEW_LAUNCHES?)$/i.test(skuId) ||
        /^(show\s*all\s*categories|see\s*more|view\s*all|all\s*categories)$/i.test(name));
    if (isCatNav) return;

    seen.add(skuId);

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
      removedUnavailable.push({ skuId, name, reason: `Unavailable at store ${store?.storeId || ''}` });
      return;
    }

    if (!finalSizes.length) {
      removedUnavailable.push({ skuId, name, reason: 'No active price returned by store' });
      return;
    }

    const rawImgCandidate =
      raw.image ||
      raw.imageUrl ||
      raw.image_url ||
      raw.imgUrl ||
      raw.thumbnail ||
      raw.mediaUrl ||
      raw.media ||
      raw.img ||
      raw.productImage ||
      raw.defaultImage ||
      raw.mobileImage ||
      raw.desktopImage ||
      raw.imageLink ||
      raw.bannerUrl ||
      raw.photo ||
      raw.pic ||
      '';
    const rawImg = normalizeDominosImageUrl(rawImgCandidate);
    const resolvedCategory = canonicalCategory(raw.categoryName || raw.category || raw._catLabel || categoryDefault);
    const vegHintStr = `${raw.type || ''} ${raw.foodType || ''} ${raw.categoryName || ''} ${raw.category || ''} ${raw._catLabel || ''} ${categoryDefault || ''} ${name}`;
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

    const rawCrusts = Array.isArray(raw.crusts) && raw.crusts.length
      ? raw.crusts
      : Array.isArray(raw.crustOptions) && raw.crustOptions.length
      ? raw.crustOptions
      : [];
    const crusts = rawCrusts.length
      ? rawCrusts.map((c) => (typeof c === 'string' ? { name: c, price: 0 } : { name: String(c.name || c.crustName || c.label), price: toNum(c.price || c.surcharge || 0) }))
      : raw.defaultCrust || raw.crustName
      ? [{ name: String(raw.defaultCrust?.name || raw.defaultCrust || raw.crustName), price: 0 }]
      : [];

    items.push({
      skuId,
      name,
      category: resolvedCategory,
      menuType: String(raw.menuType || menuTypeDefault),
      isVeg,
      isBestseller: Boolean(raw.isBestseller || bestsellerIds.has(skuId) || resolvedCategory === 'Bestsellers'),
      description: String(raw.description || raw.shortDescription || raw.shortDesc || raw.desc || '').slice(0, 260),
      image: proxyImage(rawImg),
      rawImageUrl: rawImg || null,
      basePrice: Math.min(...finalSizes.map((s) => s.price)),
      sizes: finalSizes,
      crusts,
      available: true,
      storeId: store?.storeId || '',
      source: 'live_mcp'
    });
  };

  for (const c of extractList(rawCombos)) pushEntry(c, 'DYNAMIC_COMBO', 'Combos');
  for (const p of extractList(rawProducts)) pushEntry(p, 'MAIN', p.categoryName || p.category || p._catLabel || 'Menu');
  for (const b of extractList(rawBestsellers)) pushEntry(b, 'MAIN', b.categoryName || b.category || b._catLabel || 'Bestsellers');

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
    'Beverages',
    'Desserts',
    'Beverages & Desserts'
  ];
  const orderIdx = (cat) => {
    const i = CAT_ORDER.findIndex((x) => x.toLowerCase() === String(cat).toLowerCase());
    return i === -1 ? 999 : i;
  };
  const categories = [...new Set(items.map((i) => i.category))].sort((a, b) => orderIdx(a) - orderIdx(b) || a.localeCompare(b));
  return {
    source: 'live_mcp',
    store,
    syncedAt: new Date().toISOString(),
    ttlSeconds: 180,
    items,
    removedUnavailable,
    categories,
    notice: `Synced ${items.length} live available items (${removedUnavailable.length} unavailable removed) from Domino's India MCP.`
  };
}
