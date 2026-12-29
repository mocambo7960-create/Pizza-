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

  const firstPosNum = (...vals) => {
    for (const v of vals) {
      const n = toNum(v);
      if (n > 0) return Math.round(n * 100) / 100;
    }
    return 0;
  };

  const resolvePricePair = (obj = {}, fallbackObj = null) => {
    const selling = firstPosNum(
      obj.finalPrice,
      obj.offerPrice,
      obj.discountedPrice,
      obj.sellingPrice,
      obj.price,
      obj.displayPrice,
      obj.netPrice,
      obj.effectivePrice,
      obj.comboPrice,
      obj.pricing?.finalPrice,
      obj.pricing?.offerPrice,
      obj.pricing?.sellingPrice,
      obj.pricing?.price,
      obj.priceInfo?.offerPrice,
      obj.priceInfo?.sellingPrice,
      obj.priceInfo?.price,
      obj.basePrice,
      obj.minPrice,
      obj.startingPrice,
      obj.amount,
      fallbackObj?.finalPrice,
      fallbackObj?.offerPrice,
      fallbackObj?.sellingPrice,
      fallbackObj?.price,
      fallbackObj?.basePrice
    );
    const explicitMrp = firstPosNum(
      obj.mrp,
      obj.originalPrice,
      obj.listPrice,
      obj.regularPrice,
      obj.strikePrice,
      obj.strikethroughPrice,
      obj.actualPrice,
      obj.pricing?.mrp,
      obj.pricing?.originalPrice,
      obj.pricing?.listPrice,
      obj.priceInfo?.mrp,
      obj.priceInfo?.originalPrice,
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
          if (typeof c === 'string') return { name: c, price: 0, skuId: null };
          const price = firstPosNum(c.price, c.surcharge, c.extraPrice, c.additionalPrice, c.finalPrice, 0);
          return {
            name: String(c.name || c.crustName || c.label || 'Standard').trim(),
            price,
            ...(c.skuId || c.sku_id ? { skuId: String(c.skuId || c.sku_id) } : {}),
            ...(c.sizeId || c.size_id ? { sizeId: String(c.sizeId || c.size_id) } : {})
          };
        })
        .filter((c) => c.name);
    }
    if (rawObj && (rawObj.defaultCrust || rawObj.crustName)) {
      return [{ name: String(rawObj.defaultCrust?.name || rawObj.defaultCrust || rawObj.crustName).trim(), price: 0 }];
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
      const tid = String(t.skuId || t.sku_id || t.toppingId || t.id || t.code || '').trim();
      const tName = String(t.name || t.toppingName || t.title || t.label || tid).trim();
      if (!tid || !tName || seenTop.has(tid)) continue;
      seenTop.add(tid);
      const pair = resolvePricePair(t);
      const isVeg =
        typeof t.isVeg === 'boolean'
          ? t.isVeg
          : typeof t.veg === 'boolean'
          ? t.veg
          : !NON_VEG_HINT_RE.test(`${t.type || ''} ${t.foodType || ''} ${tName}`);
      out.push({
        skuId: tid,
        name: tName,
        price: pair.price,
        mrp: pair.mrp,
        isVeg,
        group: String(t.group || t.category || (isVeg ? 'Veg Toppings' : 'Non-Veg Toppings'))
      });
    }
    return out;
  };

  const normalizeComboGroups = (rawObj = {}) => {
    const src =
      (Array.isArray(rawObj.comboGroups) && rawObj.comboGroups.length && rawObj.comboGroups) ||
      (Array.isArray(rawObj.groups) && rawObj.groups.length && rawObj.groups) ||
      (Array.isArray(rawObj.childGroups) && rawObj.childGroups.length && rawObj.childGroups) ||
      [];
    const out = [];
    for (const g of src) {
      if (!g || typeof g !== 'object') continue;
      const gid = String(g.groupId || g.group_id || g.id || g.code || g.name || '').trim();
      const rawOpts = Array.isArray(g.items) ? g.items : Array.isArray(g.products) ? g.products : Array.isArray(g.options) ? g.options : [];
      if (!gid || !rawOpts.length) continue;
      const options = rawOpts
        .map((o) => {
          if (!o || typeof o !== 'object') return null;
          const oid = String(o.skuId || o.sku_id || o.productId || o.id || '').trim();
          const oname = String(o.name || o.title || o.productName || oid).trim();
          if (!oid || !oname) return null;
          return {
            skuId: oid,
            name: oname,
            price: firstPosNum(o.extraPrice, o.priceDelta, o.surcharge, o.price, 0),
            isVeg: typeof o.isVeg === 'boolean' ? o.isVeg : !NON_VEG_HINT_RE.test(oname),
            image: proxyImage(o.image || o.imageUrl || '')
          };
        })
        .filter(Boolean);
      if (!options.length) continue;
      out.push({
        groupId: gid,
        name: String(g.name || g.title || g.label || gid).trim(),
        minSelect: Math.max(0, Number(g.minSelect ?? g.min ?? 1) || 1),
        maxSelect: Math.max(1, Number(g.maxSelect ?? g.max ?? 1) || 1),
        options
      });
    }
    return out;
  };

  const pushEntry = (raw, menuTypeDefault = 'MAIN', categoryDefault = 'Menu') => {
    if (!raw || typeof raw !== 'object') return;
    // Recursively unwrap category/subCategory container nodes that hold nested product arrays
    const rawPricePair = resolvePricePair(raw);
    const hasOwnPrice = rawPricePair.price > 0;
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
    const splitSizeAndCrust = (rawObj, fallbackLabel = '') => {
      const explicitSize = String(rawObj.sizeName || rawObj.size || rawObj.defaultSize?.name || '').trim();
      const explicitCrust = String(rawObj.crustName || rawObj.crustType || rawObj.baseName || rawObj.base || rawObj.crust?.name || (typeof rawObj.crust === 'string' ? rawObj.crust : '') || '').trim();
      if (explicitSize || explicitCrust) {
        return { sizeLabel: explicitSize || fallbackLabel || 'Standard', crustLabel: explicitCrust };
      }
      const combined = String(rawObj.name || rawObj.title || rawObj.label || fallbackLabel || '').trim();
      const dashMatch = combined.match(/^(Regular|Medium|Large|Personal|Small|Giant|Big|Single|Serves\s*\d+)\s*[-–|/:]\s*(.+)$/i);
      if (dashMatch) return { sizeLabel: dashMatch[1].trim(), crustLabel: dashMatch[2].trim() };
      const parenMatch = combined.match(/^(Regular|Medium|Large|Personal|Small|Giant)\s*\(([^)]+)\)$/i);
      if (parenMatch) return { sizeLabel: parenMatch[1].trim(), crustLabel: parenMatch[2].trim() };
      return { sizeLabel: combined || fallbackLabel || 'Standard', crustLabel: '' };
    };

    const rawSizesList = rawSizes
      .map((s, idx) => {
        const sp = resolvePricePair(s, raw);
        if (sp.price <= 0) return null;
        const { sizeLabel, crustLabel } = splitSizeAndCrust(s, `Option ${idx + 1}`);
        const sizeCrusts = normalizeCrusts(s.crusts || s.crustOptions || s.bases, s);
        return {
          sizeId: s.sizeId ?? s.size_id ?? s.id ?? idx + 1,
          ...(s.skuId || s.sku_id ? { skuId: String(s.skuId || s.sku_id) } : {}),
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
    // so Size cards and Crust chips map 1-to-1 to Domino's EXACT variant skuId and live price!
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

    const defaultSizeLabel = String(raw.sizeName || raw.size || raw.defaultSize?.name || raw.defaultSize || 'Standard').trim() || 'Standard';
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

    const crusts = normalizeCrusts(raw.crusts || raw.crustOptions, raw);
    const toppings = normalizeToppings(raw);
    const comboGroups = normalizeComboGroups(raw);

    // Pick lowest-priced size for card display price + matching MRP (never mismatch MRP from a larger size!)
    const lowestSize = [...finalSizes].sort((a, b) => a.price - b.price)[0];
    const basePrice = lowestSize.price;
    const baseMrp = lowestSize.mrp >= basePrice ? lowestSize.mrp : basePrice;
    const hasDiscount = Boolean(baseMrp > basePrice || finalSizes.some((s) => s.hasDiscount));
    const discountAmount = baseMrp > basePrice ? Math.round((baseMrp - basePrice) * 100) / 100 : 0;
    const discountPercent = baseMrp > basePrice ? Math.round(((baseMrp - basePrice) / baseMrp) * 100) : 0;
    const maxDiscountPercent = Math.max(discountPercent, ...finalSizes.map((s) => s.discountPercent || 0));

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
