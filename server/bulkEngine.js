import { EventEmitter } from 'node:events';
import { store, uid } from './store.js';
import { getRecommendedDispatchTuning } from './proxy.js';
import { toValidCoord, hasValidCoords } from './geocoder.js';
import {
  callDominosTool,
  runGiftCardAdapter,
  deepFindValue,
  isCartNotFoundError,
  isSessionAuthError,
  extractStoreFromPayload,
  getUserAssignedSession
} from './dominosClient.js';

export const engineEvents = new EventEmitter();
engineEvents.setMaxListeners(50);

const activeBatches = new Set();
const pausedBatches = new Set();
const busySessions = new Set();
let queuedLegsCount = 0;
let closedSessionsCount = 0;
let lastReaperRunAt = null;
let rrCursor = 0;

export function getEngineTelemetry() {
  return {
    activeBatches: activeBatches.size,
    busySessionsCount: busySessions.size,
    busySessionIds: [...busySessions],
    queuedLegsCount,
    closedSessionsCount,
    lastReaperRunAt
  };
}

export function closeIdleAccountSessions(maxIdleMinutes = 10) {
  const now = Date.now();
  const cutoff = maxIdleMinutes * 60_000;
  let closedNow = 0;
  for (const acc of store.state.accounts) {
    if (busySessions.has(acc.id)) continue;
    if (acc.runtimeOpen) {
      const last = acc.lastUsedAt ? Date.parse(acc.lastUsedAt) : 0;
      if (maxIdleMinutes === 0 || now - last >= cutoff) {
        acc.runtimeOpen = false;
        acc.lastClosedAt = new Date().toISOString();
        closedNow += 1;
        closedSessionsCount += 1;
      }
    }
  }
  lastReaperRunAt = new Date().toISOString();
  if (closedNow > 0) store.saveSoon();
  return { closedNow, closedTotal: closedSessionsCount, checkedAt: lastReaperRunAt };
}

setInterval(() => {
  const maxIdle = Number(store.state.settings.bulkDefaults?.idleCloseMinutes || 10);
  closeIdleAccountSessions(maxIdle);
}, 60_000).unref?.();

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function emitOrderUpdate(order, eventType = 'order_update') {
  order.updatedAt = new Date().toISOString();
  store.saveSoon();
  engineEvents.emit('event', {
    type: eventType,
    orderId: order.id,
    userId: order.userId,
    status: order.status,
    updatedAt: order.updatedAt
  });
}

function pushLegLog(leg, status, adminNote, userNote = null) {
  const now = new Date().toISOString();
  leg.status = status;
  leg.stepLabel = userNote || adminNote;
  leg.updatedAt = now;
  if (!leg.timeline) leg.timeline = [];
  leg.timeline.push({ at: now, status, note: adminNote, userNote: userNote || adminNote });
}

function selectBestHiddenPromo(accountCategory, cartSubtotal) {
  const now = new Date().toISOString().slice(0, 10);
  const candidates = store.state.promos.filter((p) => {
    if (!p.active) return false;
    if (p.expiresAt && p.expiresAt < now) return false;
    if (p.usesCount >= p.maxUses) return false;
    if (cartSubtotal < (p.minCartValue || 0)) return false;
    if (p.category !== 'all' && p.category !== accountCategory) return false;
    return true;
  });
  if (!candidates.length) return null;
  let best = null;
  let bestSavings = 0;
  for (const p of candidates) {
    const raw =
      p.discountType === 'percent'
        ? (cartSubtotal * Number(p.discountValue || 0)) / 100
        : Number(p.discountValue || 0);
    const capped = Math.min(raw, Number(p.maxDiscount || raw), cartSubtotal);
    if (capped > bestSavings) {
      bestSavings = Math.round(capped * 100) / 100;
      best = p;
    }
  }
  return best ? { promo: best, savings: bestSavings } : null;
}

function reserveGiftCardForLeg(neededAmount, orderId, legId, accountId) {
  if (!store.state.settings.bulkDefaults.autoApplyGiftCard) return null;
  const today = new Date().toISOString().slice(0, 10);
  const available = store.state.giftCards
    .filter((gc) => gc.status === 'available' && gc.balance > 0 && (!gc.expiresAt || gc.expiresAt >= today))
    .sort((a, b) => a.balance - b.balance);
  if (!available.length) return null;

  const exactOrCover = available.find((gc) => gc.balance >= neededAmount);
  const chosen = exactOrCover || available[available.length - 1];
  const applyAmount = Math.min(chosen.balance, Math.max(0, Math.round(neededAmount * 100) / 100));
  if (applyAmount <= 0) return null;

  chosen.status = 'reserved';
  chosen.assignedOrderId = orderId;
  chosen.assignedLegId = legId;
  chosen.assignedAccountId = accountId;
  chosen.history.unshift({ at: new Date().toISOString(), event: 'RESERVED', note: `Reserved Rs ${applyAmount} for ${orderId} / ${legId}` });
  store.saveSoon();
  return { card: chosen, applyAmount };
}

function finalizeGiftCard(card, appliedAmount, orderId, legId) {
  if (!card) return;
  card.balance = Math.max(0, Math.round((card.balance - appliedAmount) * 100) / 100);
  card.status = card.balance <= 0 ? 'depleted' : 'available';
  card.history.unshift({ at: new Date().toISOString(), event: 'APPLIED', note: `Applied Rs ${appliedAmount} to ${orderId} / ${legId}. Remaining: Rs ${card.balance}` });
  if (card.status === 'available') {
    card.assignedOrderId = null;
    card.assignedLegId = null;
    card.assignedAccountId = null;
  }
  store.saveSoon();
}

function releaseGiftCard(card, reason) {
  if (!card) return;
  card.status = card.balance > 0 ? 'available' : 'depleted';
  card.assignedOrderId = null;
  card.assignedLegId = null;
  card.assignedAccountId = null;
  card.history.unshift({ at: new Date().toISOString(), event: 'RELEASED', note: reason });
  store.saveSoon();
}

function pickAccountForLeg(preferredCategory, usedIdsInBatch, preferredUserId = '') {
  const now = Date.now();
  const pool = store.state.accounts.filter((a) => {
    if (a.status === 'cooldown' && a.cooldownUntil && Date.parse(a.cooldownUntil) <= now) {
      a.status = 'active';
      a.cooldownUntil = null;
    }
    return a.status === 'active' && a.sessionToken && !busySessions.has(a.id) && a.ordersToday < (a.dailyOrderCap || 5);
  });
  const notUsedYet = pool.filter((a) => !usedIdsInBatch.has(a.id));
  const basePool = notUsedYet.length ? notUsedYet : pool;
  const orderPool = basePool.filter((a) => !a.menuOnly);
  const candidates = orderPool.length ? orderPool : basePool;
  if (!candidates.length) return null;

  if (preferredCategory && preferredCategory !== 'any') {
    const catMatch = candidates.find((a) => a.category === preferredCategory);
    if (catMatch) return catMatch;
  }
  if (preferredUserId) {
    const pinned = getUserAssignedSession(preferredUserId);
    if (pinned && candidates.some((c) => c.id === pinned.id)) return pinned;
  }
  const strategy = store.state.settings.bulkDefaults?.sessionStrategy || 'least_used';
  if (strategy === 'round_robin') {
    const chosen = candidates[rrCursor % candidates.length];
    rrCursor += 1;
    return chosen;
  }
  if (strategy === 'category_priority') {
    const order = store.state.settings.bulkDefaults?.preferredCategoryOrder || ['fresh', 'used', 'old'];
    return [...candidates].sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category) || a.ordersToday - b.ordersToday)[0];
  }
  return [...candidates].sort((a, b) => a.ordersToday - b.ordersToday)[0];
}

function recomputeParentStatus(order) {
  const legs = order.legs || [];
  if (!legs.length) return;
  const statuses = legs.map((l) => l.status);
  if (statuses.every((s) => s === 'DELIVERED')) order.status = 'DELIVERED';
  else if (statuses.every((s) => s === 'CANCELLED')) order.status = 'CANCELLED';
  else if (statuses.some((s) => s === 'AWAITING_OTP_OR_ADMIN')) order.status = 'AWAITING_CONFIRMATION';
  else if (statuses.some((s) => s === 'FAILED')) order.status = 'PARTIAL_ATTENTION';
  else if (statuses.some((s) => s === 'OUT_FOR_DELIVERY')) order.status = 'OUT_FOR_DELIVERY';
  else if (statuses.some((s) => s === 'PREPARING')) order.status = 'PREPARING';
  else if (statuses.some((s) => s === 'ORDER_PLACED')) order.status = 'ORDER_PLACED';
  else if (statuses.some((s) => ['SESSION_ASSIGNED', 'RESOLVING_STORE', 'BUILDING_CART', 'APPLYING_PROMO', 'APPLYING_GIFT_CARD', 'PLACING_ORDER'].includes(s))) {
    order.status = 'PROCESSING';
  }
}

function numOrNull(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = typeof val === 'string' ? Number(val.replace(/[₹,\s]/g, '')) : Number(val);
  return Number.isFinite(n) ? n : null;
}

/**
 * Single source of truth matching Domino's live `initialize-shopping-cart` MCP schema:
 * required top-level: sessionToken, request
 * required request: storeId (string), latitude (string), longitude (string), cartItems ({ cartItems: [...] })
 * required per item: skuId, sizeId, menuType, quantity, toppings, childItems
 */
export function buildDominosCartPayload({
  storeId,
  latitude,
  longitude,
  items,
  promoCode = '',
  applyDefaultPromo = true,
  useWallet = false
} = {}) {
  const sid = String(storeId || '').trim();
  const latNum = toValidCoord(latitude, -90, 90);
  const lngNum = toValidCoord(longitude, -180, 180);
  if (!sid) throw new Error('Missing storeId required to build Domino\'s cart.');
  if (!hasValidCoords(latNum, lngNum)) throw new Error('Missing valid latitude/longitude required to build Domino\'s cart.');
  if (!Array.isArray(items) || !items.length) throw new Error('At least 1 item is required to build Domino\'s cart.');

  const cleanPromo = String(promoCode || '').trim().toUpperCase();
  const normalizedItems = items.map((it, idx) => {
    const skuId = String(it?.variantSkuId || it?.skuId || '').trim();
    if (!skuId) throw new Error(`Cart item #${idx + 1} is missing skuId.`);
    const sizeId =
      it?.sizeId !== undefined && it?.sizeId !== null && String(it.sizeId).trim() !== ''
        ? String(it.sizeId).trim()
        : '2';
    const menuType = ['MAIN', 'DYNAMIC_COMBO', 'LOYALTY'].includes(String(it?.menuType || '').toUpperCase())
      ? String(it.menuType).toUpperCase()
      : 'MAIN';
    const quantity = Math.max(1, Math.min(20, Math.round(Number(it?.quantity || 1))));
    const topMap = new Map();
    for (const t of Array.isArray(it?.toppings) ? it.toppings : []) {
      if (!t || t.skuId === undefined || t.skuId === null) continue;
      const tSku = String(t.skuId).trim();
      if (!tSku) continue;
      const tQty = Math.max(1, Math.min(5, Math.round(Number(t.quantity || 1))));
      topMap.set(tSku, Math.min(5, (topMap.get(tSku) || 0) + tQty));
    }
    const toppings = [...topMap.entries()].map(([tSku, tQty]) => ({ skuId: tSku, quantity: tQty }));
    const childItems = (Array.isArray(it?.childItems) ? it.childItems : [])
      .filter((ch) => ch && ch.groupId && ch.skuId)
      .map((ch) => ({
        groupId: String(ch.groupId).trim(),
        skuId: String(ch.skuId).trim(),
        quantity: Math.max(1, Math.min(5, Math.round(Number(ch.quantity || 1))))
      }));
    return {
      childItems,
      menuType,
      quantity,
      sizeId,
      skuId,
      toppings
    };
  });

  return {
    storeId: sid,
    latitude: String(latNum),
    longitude: String(lngNum),
    cartItems: {
      cartItems: normalizedItems
    },
    ...(cleanPromo ? { promoCode: cleanPromo } : {}),
    applyDefaultPromo: cleanPromo ? false : Boolean(applyDefaultPromo),
    useWallet: Boolean(useWallet)
  };
}

export function extractCartSummary(data) {
  const cd = data && typeof data === 'object' ? data : {};
  const nested = cd.cart || cd.data?.cart || cd.response?.cart || cd.data || cd.response || cd;
  const cartIdRaw = deepFindValue(
    cd,
    ['cartId', 'cart_id', 'cartID', 'activeCartId', 'shoppingCartId'],
    5
  );
  const cartId = cartIdRaw && !/^(null|undefined|none)$/i.test(String(cartIdRaw).trim()) ? String(cartIdRaw).trim() : '';

  const subTotal = numOrNull(
    nested?.subTotal ?? nested?.subtotal ?? nested?.itemTotal ?? nested?.itemsTotal ?? cd.subTotal ?? cd.subtotal
  );
  const cgst = numOrNull(nested?.cgst ?? cd.cgst) || 0;
  const sgst = numOrNull(nested?.sgst ?? cd.sgst) || 0;
  const explicitTax = numOrNull(
    nested?.gst ?? nested?.tax ?? nested?.taxes ?? nested?.totalTax ?? nested?.taxAmount ?? cd.gst ?? cd.tax ?? cd.totalTax
  );
  const tax = explicitTax !== null ? explicitTax : cgst + sgst > 0 ? Math.round((cgst + sgst) * 100) / 100 : null;
  const discount = numOrNull(
    nested?.discount ?? nested?.totalDiscount ?? nested?.promoDiscount ?? nested?.discountAmount ?? cd.discount ?? cd.promoDiscount
  );
  const explicitGrand = numOrNull(
    nested?.grandTotal ??
      nested?.payableAmount ??
      nested?.amountPayable ??
      nested?.netPayableAmount ??
      nested?.totalPayable ??
      nested?.finalAmount ??
      nested?.cartTotal ??
      nested?.cartValue ??
      nested?.orderTotal ??
      nested?.billTotal ??
      nested?.netAmount ??
      nested?.netPayable ??
      nested?.totalAmount ??
      nested?.total ??
      cd.grandTotal ??
      cd.payableAmount ??
      cd.amountPayable ??
      cd.totalPayable ??
      cd.finalAmount ??
      cd.cartTotal ??
      cd.netAmount ??
      cd.totalAmount ??
      cd.total
  );
  const grandTotal =
    explicitGrand !== null && explicitGrand > 0
      ? explicitGrand
      : subTotal !== null && subTotal > 0
      ? Math.max(0, subTotal + (tax || 0) - (discount || 0))
      : 0;
  const walletApplied = numOrNull(nested?.walletAmount ?? nested?.walletApplied ?? cd.walletApplied);
  const appliedPromo = String(
    nested?.appliedPromo?.code || nested?.appliedPromo || nested?.promoCode || cd.promoCode || ''
  ).trim();
  const itemsArr = nested?.items || nested?.cartItems?.cartItems || nested?.cartItems || cd.items || [];
  const itemCount = Array.isArray(itemsArr) ? itemsArr.length : 0;
  return {
    cartId,
    grandTotal: Math.round(grandTotal * 100) / 100,
    subTotal,
    tax,
    discount,
    walletApplied,
    appliedPromo: appliedPromo || null,
    itemCount,
    keys: Object.keys(cd).slice(0, 14)
  };
}

async function resolveStoreCoordsForOrder(order, account) {
  let storeId = String(order.store?.storeId || '').trim();
  const addrLat = toValidCoord(order.address?.lat, -90, 90);
  const addrLng = toValidCoord(order.address?.lng, -180, 180);
  const storeLat = toValidCoord(order.store?.lat, -90, 90);
  const storeLng = toValidCoord(order.store?.lng, -180, 180);
  const lat = hasValidCoords(addrLat, addrLng) ? addrLat : hasValidCoords(storeLat, storeLng) ? storeLat : null;
  const lng = hasValidCoords(addrLat, addrLng) ? addrLng : hasValidCoords(storeLat, storeLng) ? storeLng : null;
  if (!storeId && hasValidCoords(lat, lng)) {
    try {
      const storeResp = await callDominosTool(
        'resolve-delivery-store',
        {
          latitude: lat,
          longitude: lng,
          ...(order.address?.formattedAddress ? { searchQuery: order.address.formattedAddress } : {})
        },
        account,
        { userId: 'admin_bypass', skipStoreCapture: true }
      );
      const parsed = extractStoreFromPayload(storeResp.data);
      if (parsed?.kind === 'unserviceable') {
        const unservErr = new Error(parsed.message || "Domino's does not deliver to this address.");
        unservErr.code = 'UNSERVICEABLE';
        throw unservErr;
      }
      const sid =
        parsed?.store?.storeId ||
        deepFindValue(storeResp.data, ['storeId', 'storeCode', 'store_id', 'store_code', 'outletId', 'branchId'], 6);
      if (sid && !/^(null|undefined|none|0)$/i.test(String(sid).trim())) storeId = String(sid).trim();
    } catch (err) {
      if (err.code === 'UNSERVICEABLE') throw err;
      // fall through to get-combos
    }
  }
  if (!storeId) {
    try {
      const combosResp = await callDominosTool('get-combos', {}, account, {
        userId: 'admin_bypass',
        skipStoreCapture: true
      });
      const sid = deepFindValue(combosResp.data, ['storeId', 'storeCode', 'store_id', 'store_code', 'outletId', 'branchId'], 6);
      if (sid && !/^(null|undefined|none|0)$/i.test(String(sid).trim())) storeId = String(sid).trim();
    } catch {
      // handled by explicit check below
    }
  }
  return { storeId, lat, lng };
}

async function buildLiveCartOnAccount(
  order,
  leg,
  account,
  { promoCode = '', applyDefaultPromo = true, _storeOverride = '', _rebuiltForStore = false } = {}
) {
  const resolved = await resolveStoreCoordsForOrder(order, account);
  const storeId = _storeOverride || resolved.storeId;
  const { lat, lng } = resolved;
  const cartPayload = buildDominosCartPayload({
    storeId,
    latitude: lat,
    longitude: lng,
    items: leg.items,
    promoCode,
    applyDefaultPromo,
    useWallet: false
  });
  leg.resolvedStoreId = cartPayload.storeId;
  leg.cartError = null;

  let cartResp;
  try {
    cartResp = await callDominosTool('initialize-shopping-cart', cartPayload, account, {
      userId: 'admin_bypass',
      skipStoreCapture: true
    });
  } catch (err) {
    if (isCartNotFoundError(err.message || '')) {
      leg.dominosCartId = null;
      account.cartId = '';
    }
    return { ok: false, error: err.message || "Domino's cart build failed.", code: err.code || 'CART_BUILD_ERR', cartPayload, summary: null, rawData: null };
  }
  const cd = cartResp.data || {};
  if (isSessionAuthError(cd)) {
    return {
      ok: false,
      error: String(cd.error || cd.message || "Domino's OTP session expired."),
      code: 'SESSION_EXPIRED',
      cartPayload,
      summary: null,
      rawData: cd
    };
  }
  const summary = extractCartSummary(cd);

  // Domino's may reject a promo/default-promo on combos; caller can inspect or retry cleanly without promo.
  if (!Number.isFinite(summary.grandTotal) || summary.grandTotal <= 0) {
    const inlineCartErr = String(cd.error || cd.message || "Domino's cart did not return a valid grandTotal.");
    if (isCartNotFoundError(inlineCartErr)) {
      leg.dominosCartId = null;
      account.cartId = '';
    }
    return { ok: false, error: inlineCartErr, cartPayload, summary, rawData: cd };
  }

  leg.liveCartGrandTotal = summary.grandTotal;
  if (summary.cartId) {
    leg.dominosCartId = summary.cartId;
    account.cartId = summary.cartId;
    account.cartHasBootstrapItem = false;
  }
  leg.cartSummary = {
    ...summary,
    builtAt: new Date().toISOString(),
    promoSent: cartPayload.promoCode || null,
    applyDefaultPromo: cartPayload.applyDefaultPromo,
    addressSynced: false
  };
  leg.deliverySnapshot = {
    formattedAddress: order.address?.formattedAddress || `${order.address?.houseNo || ''}, ${order.address?.landmark || ''}`,
    addressType: order.address?.addressType || 'Home',
    city: order.address?.city || '',
    pincode: order.address?.pincode || '',
    lat: cartPayload.latitude,
    lng: cartPayload.longitude,
    receiverName: order.receiver?.name || '',
    receiverPhone: order.receiver?.phone || '',
    forSomeoneElse: Boolean(order.receiver?.forSomeoneElse)
  };

  // Validate & bind delivery store + address AFTER cartId exists (Domino's resolve-delivery-store requires cartId!)
  if (leg.dominosCartId) {
    try {
      const storeResp = await callDominosTool(
        'resolve-delivery-store',
        {
          cartId: leg.dominosCartId,
          storeId: cartPayload.storeId,
          latitude: cartPayload.latitude,
          longitude: cartPayload.longitude,
          ...(leg.deliverySnapshot.formattedAddress ? { searchQuery: leg.deliverySnapshot.formattedAddress } : {})
        },
        account,
        { userId: 'admin_bypass', highLoadBoost: true, skipStoreCapture: true }
      );
      const parsed = extractStoreFromPayload(storeResp.data);
      const checkedAt = new Date().toISOString();
      if (parsed?.kind === 'unserviceable') {
        leg.addressValidation = {
          ok: false,
          deliverable: false,
          storeId: cartPayload.storeId,
          formattedAddress: leg.deliverySnapshot.formattedAddress,
          message: parsed.message || "Domino's does not deliver to this address.",
          checkedAt
        };
        return {
          ok: false,
          code: 'UNSERVICEABLE',
          error: leg.addressValidation.message,
          cartPayload,
          summary,
          rawData: storeResp.data
        };
      }
      const resolvedSid = String(
        parsed?.store?.storeId ||
          deepFindValue(storeResp.data, ['storeId', 'storeCode', 'store_id', 'store_code'], 5) ||
          ''
      ).trim();
      if (resolvedSid && resolvedSid !== cartPayload.storeId && !_rebuiltForStore) {
        // Address actually belongs to a different Domino's store — rebuild cart once for the exact servicing store!
        return await buildLiveCartOnAccount(order, leg, account, {
          promoCode,
          applyDefaultPromo,
          _storeOverride: resolvedSid,
          _rebuiltForStore: true
        });
      }
      if (resolvedSid) leg.resolvedStoreId = resolvedSid;
      leg.addressValidation = {
        ok: true,
        deliverable: true,
        storeId: leg.resolvedStoreId || cartPayload.storeId,
        storeName: parsed?.store?.name || order.store?.name || '',
        etaMinutes: parsed?.store?.etaMinutes || order.store?.etaMinutes || null,
        formattedAddress: leg.deliverySnapshot.formattedAddress,
        checkedAt
      };
      leg.cartSummary.addressSynced = true;
    } catch (bindErr) {
      leg.cartSummary.storeBindWarning = String(bindErr.message || 'Could not confirm resolve-delivery-store');
      if (isCartNotFoundError(bindErr.message || '')) {
        leg.dominosCartId = null;
        account.cartId = '';
      }
    }
  }

  return { ok: true, cartPayload, summary, rawData: cd };
}

async function placeOrderForLeg(
  order,
  leg,
  account,
  { paymentMode = null, reservedGC = null, appliedPromo = null, _retriedFreshCart = false } = {}
) {
  if (leg.addressValidation && leg.addressValidation.deliverable === false) {
    throw new Error(leg.addressValidation.message || "Domino's does not deliver to this address.");
  }
  const gcApplied = Number(reservedGC?.applyAmount ?? leg.hiddenGiftCardAmount ?? 0);
  const remainingToPay = Math.max(0, Math.round((Number(leg.liveCartGrandTotal || 0) - gcApplied) * 100) / 100);
  const resolvedMode =
    paymentMode && ['UPI', 'CASH', 'WALLET_ONLY'].includes(String(paymentMode).toUpperCase())
      ? String(paymentMode).toUpperCase()
      : remainingToPay <= 0
      ? 'WALLET_ONLY'
      : 'UPI';

  pushLegLog(
    leg,
    'PLACING_ORDER',
    `Calling live place-order (${resolvedMode}, ₹${remainingToPay > 0 ? remainingToPay : leg.liveCartGrandTotal})`,
    'Confirming order with store'
  );
  emitOrderUpdate(order, 'leg_update');

  const addr = order.address || {};
  const rec = order.receiver || {};
  let placeResp;
  try {
    placeResp = await callDominosTool(
      'place-order',
      {
        paymentMode: resolvedMode,
        price: remainingToPay > 0 ? remainingToPay : leg.liveCartGrandTotal,
        ...(leg.dominosCartId ? { cartId: leg.dominosCartId } : {}),
        ...(rec.name ? { customerName: rec.name, receiverName: rec.name } : {}),
        ...(rec.phone ? { customerMobile: rec.phone, receiverMobile: rec.phone, mobile: rec.phone } : {}),
        ...(addr.formattedAddress ? { address: addr.formattedAddress } : {}),
        ...(addr.houseNo ? { houseNo: addr.houseNo } : {}),
        ...(addr.floorTower ? { floorTower: addr.floorTower } : {}),
        ...(addr.street ? { street: addr.street } : {}),
        ...(addr.landmark ? { landmark: addr.landmark } : {}),
        ...(addr.city ? { city: addr.city } : {}),
        ...(addr.pincode ? { pincode: addr.pincode } : {}),
        ...(addr.instructions ? { instructions: addr.instructions } : {}),
        ...(addr.addressType ? { addressType: addr.addressType } : {})
      },
      account,
      { userId: 'admin_bypass', skipStoreCapture: true }
    );
  } catch (err) {
    if (isCartNotFoundError(err.message || '')) {
      leg.dominosCartId = null;
      leg.liveCartGrandTotal = 0;
      account.cartId = '';
      // Safe auto-rebuild ONCE only when no gift card is locked/applied yet (avoids double-applying GC!)
      if (!_retriedFreshCart && !reservedGC && !(leg.hiddenGiftCardAmount > 0)) {
        const rebuilt = await buildLiveCartOnAccount(order, leg, account, {
          promoCode: appliedPromo?.promo?.code || '',
          applyDefaultPromo: false
        });
        if (rebuilt.ok) {
          return await placeOrderForLeg(order, leg, account, {
            paymentMode,
            reservedGC,
            appliedPromo,
            _retriedFreshCart: true
          });
        }
      }
    }
    throw err;
  }

  const d = placeResp.data || {};
  const otpReq = Boolean(deepFindValue(d, ['otpRequired', 'verificationRequired', 'requiresOtp', 'isOtpRequired'], 4));
  if (otpReq) {
    pushLegLog(leg, 'AWAITING_OTP_OR_ADMIN', "Domino's requested OTP/verification. Complete manually.", 'Order awaiting store confirmation');
    recomputeParentStatus(order);
    emitOrderUpdate(order, 'leg_update');
    return { placed: false, awaitingVerification: true };
  }

  let realOrderIdRaw = deepFindValue(
    d,
    ['orderId', 'order_id', 'orderNumber', 'order_number', 'orderNo', 'order_no', 'dpiOrderId'],
    5
  );
  if (!realOrderIdRaw && typeof (d.text || d.message) === 'string') {
    const m = String(d.text || d.message).match(/\border\s*(?:id|no\.?|number|#)?\s*(?:is|=|:|#)?\s*(\d{5,18}|[A-Z0-9-]{6,22})\b/i);
    if (m && !/^(placed|created|failed|pending|error|status|found)$/i.test(m[1])) realOrderIdRaw = m[1];
  }
  const realOrderId = realOrderIdRaw ? String(realOrderIdRaw).trim() : '';
  if (!realOrderId) {
    const msg = String(d.error || d.message || d.text || "Domino's place-order returned no orderId.");
    if (isCartNotFoundError(msg)) {
      leg.dominosCartId = null;
      leg.liveCartGrandTotal = 0;
      account.cartId = '';
      if (!_retriedFreshCart && !reservedGC && !(leg.hiddenGiftCardAmount > 0)) {
        const rebuilt = await buildLiveCartOnAccount(order, leg, account, {
          promoCode: appliedPromo?.promo?.code || '',
          applyDefaultPromo: false
        });
        if (rebuilt.ok) {
          return await placeOrderForLeg(order, leg, account, {
            paymentMode,
            reservedGC,
            appliedPromo,
            _retriedFreshCart: true
          });
        }
      }
    }
    throw new Error(msg);
  }

  leg.dominosOrderId = realOrderId;
  leg.placedAt = new Date().toISOString();
  leg.awaitingManualGiftCard = false;
  leg.paymentQrUrl = deepFindValue(d, ['publicUrl', 'qrUrl', 'paymentUrl', 'upiUrl'], 4) || null;
  leg.etaMinutes = Number(deepFindValue(d, ['etaMinutes', 'eta', 'estimatedDeliveryMinutes'], 4) || order.store?.etaMinutes || 0) || null;
  leg.mapUrl = deepFindValue(d, ['mapUrl', 'trackingUrl', 'liveTrackingUrl'], 4) || null;
  // Domino's consumes the active cart on order placement — clear account.cartId so the next order never hits a stale cartId!
  account.cartId = '';
  if (appliedPromo?.promo) appliedPromo.promo.usesCount += 1;
  if (reservedGC?.card) finalizeGiftCard(reservedGC.card, reservedGC.applyAmount, order.id, leg.id);
  account.ordersToday = (account.ordersToday || 0) + 1;

  pushLegLog(leg, 'ORDER_PLACED', `Live order confirmed #${realOrderId} (${resolvedMode})`, `Order confirmed (#${realOrderId})`);
  recomputeParentStatus(order);
  emitOrderUpdate(order, 'leg_update');
  return { placed: true, dominosOrderId: realOrderId, paymentMode: resolvedMode, remainingToPay };
}

/**
 * 100% REAL Domino's MCP execution — ZERO fake order IDs, ZERO fake riders, ZERO simulated statuses.
 * Correct call order: initialize-shopping-cart FIRST (returns real cartId) → resolve-delivery-store (binds cartId) → gift card → place-order.
 */
async function executeSingleLeg(order, leg, usedAccountIds) {
  if (['CANCELLED', 'DELIVERED', 'ORDER_PLACED', 'PREPARING', 'OUT_FOR_DELIVERY'].includes(leg.status) || leg.dominosOrderId) {
    return;
  }
  let reservedGC = null;
  let lockedAccount = null;

  try {
    let account = leg.assignedAccountId ? store.state.accounts.find((a) => a.id === leg.assignedAccountId) : null;
    if (!account || account.status !== 'active' || !account.sessionToken || busySessions.has(account.id) || account.ordersToday >= (account.dailyOrderCap || 5)) {
      account = pickAccountForLeg(leg.preferredCategory || 'any', usedAccountIds, order.userId);
    }
    if (!account) {
      pushLegLog(leg, 'AWAITING_OTP_OR_ADMIN', 'No active OTP-verified session available in pool. Add a real session via Admin → Sessions & Live OTP.', 'Order received — awaiting store confirmation');
      recomputeParentStatus(order);
      emitOrderUpdate(order, 'leg_update');
      return;
    }

    lockedAccount = account;
    busySessions.add(account.id);
    account.runtimeOpen = true;
    usedAccountIds.add(account.id);
    leg.assignedAccountId = account.id;
    leg.assignedAccountLabel = account.label;
    leg.assignedAccountCategory = account.category;
    account.lastUsedAt = new Date().toISOString();

    pushLegLog(leg, 'SESSION_ASSIGNED', `Locked ${account.label} [${account.category}]`, 'Preparing your order with the store');
    recomputeParentStatus(order);
    emitOrderUpdate(order, 'leg_update');

    // 1. Hidden promo rule lookup (skip if gift cards are enabled & available — Domino's T&C disallows promo+gift card stacking!)
    const hasAvailableGc =
      Boolean(store.state.settings.bulkDefaults.autoApplyGiftCard) &&
      store.state.giftCards.some((g) => g.status === 'available' && g.balance > 0);
    let appliedPromo = null;
    if (store.state.settings.bulkDefaults.autoApplyPromo && !hasAvailableGc) {
      const match = selectBestHiddenPromo(account.category, leg.itemTotal);
      if (match) {
        appliedPromo = match;
        leg.hiddenPromoCode = match.promo.code;
        leg.hiddenPromoDiscount = match.savings;
        pushLegLog(leg, 'APPLYING_PROMO', `Matched hidden promo ${match.promo.code}`, 'Preparing your cart');
      }
    }

    // 2. Build live cart FIRST via exact nested initialize-shopping-cart schema, then bind store with returned cartId
    pushLegLog(leg, 'BUILDING_CART', `Calling live initialize-shopping-cart (${leg.items.length} customized item(s))`, 'Building your customized cart');
    emitOrderUpdate(order, 'leg_update');
    let buildRes = await buildLiveCartOnAccount(order, leg, account, {
      promoCode: appliedPromo?.promo?.code || '',
      applyDefaultPromo: !hasAvailableGc && !appliedPromo
    });
    const nonPromoFatalCodes = new Set(['SESSION_EXPIRED', 'SESSION_REQUIRED', 'CLOUDFRONT_BLOCKED', 'PROXY_AUTH_FAILED', 'UNSERVICEABLE']);
    if (!buildRes.ok && (appliedPromo || !hasAvailableGc) && !nonPromoFatalCodes.has(buildRes.code)) {
      // Clean retry without promo / default promo in case promo caused rejection
      appliedPromo = null;
      leg.hiddenPromoCode = null;
      leg.hiddenPromoDiscount = 0;
      buildRes = await buildLiveCartOnAccount(order, leg, account, {
        promoCode: '',
        applyDefaultPromo: false
      });
    }
    if (!buildRes.ok) {
      leg.cartError = buildRes.error;
      const err = new Error(buildRes.error);
      if (buildRes.code) err.code = buildRes.code;
      throw err;
    }

    // 3. Live gift card apply (if enabled & available)
    if (store.state.settings.bulkDefaults.autoApplyGiftCard && !(leg.hiddenGiftCardAmount > 0 && leg.manualGiftCardApplied)) {
      reservedGC = reserveGiftCardForLeg(leg.liveCartGrandTotal, order.id, leg.id, account.id);
      if (reservedGC) {
        leg.hiddenGiftCardId = reservedGC.card.id;
        leg.hiddenGiftCardCode = reservedGC.card.code;
        leg.hiddenGiftCardAmount = reservedGC.applyAmount;
        if (!store.state.settings.webAdapters?.giftCardApplyUrl) {
          releaseGiftCard(reservedGC.card, 'Gift card apply REST endpoint not configured; cart built and paused for manual apply.');
          leg.hiddenGiftCardAmount = 0;
          leg.awaitingManualGiftCard = true;
          pushLegLog(
            leg,
            'AWAITING_OTP_OR_ADMIN',
            `Cart #${leg.dominosCartId || 'ready'} built (₹${leg.liveCartGrandTotal}). Configure Gift Card Apply URL in Proxy & MCP Lab or use Manual Gift Card Apply below.`,
            'Order received — finalizing payment'
          );
          recomputeParentStatus(order);
          emitOrderUpdate(order, 'leg_update');
          return;
        }
        pushLegLog(leg, 'APPLYING_GIFT_CARD', `Applying gift card ****${reservedGC.card.code.slice(-4)} (₹${reservedGC.applyAmount})`, 'Finalizing order payment');
        emitOrderUpdate(order, 'leg_update');
        const gcRes = await runGiftCardAdapter({
          action: 'apply',
          code: reservedGC.card.code,
          pin: reservedGC.card.pin,
          amount: reservedGC.applyAmount,
          orderId: order.id,
          cartId: leg.dominosCartId || '',
          storeId: leg.resolvedStoreId || '',
          sessionToken: account.sessionToken || ''
        });
        if (!gcRes.ok) {
          releaseGiftCard(reservedGC.card, gcRes.message || `Adapter HTTP ${gcRes.status}`);
          leg.hiddenGiftCardAmount = 0;
          leg.awaitingManualGiftCard = true;
          pushLegLog(
            leg,
            'AWAITING_OTP_OR_ADMIN',
            `Gift card apply failed: ${gcRes.message || gcRes.status} (Cart #${leg.dominosCartId || 'ready'} preserved)`,
            'Order received — finalizing payment'
          );
          recomputeParentStatus(order);
          emitOrderUpdate(order, 'leg_update');
          return;
        }
        if (Number.isFinite(Number(gcRes.appliedAmount)) && Number(gcRes.appliedAmount) > 0) {
          reservedGC.applyAmount = Math.min(reservedGC.card.balance, Number(gcRes.appliedAmount));
          leg.hiddenGiftCardAmount = reservedGC.applyAmount;
        }
      }
    }

    // 4. Live place-order call
    await placeOrderForLeg(order, leg, account, { reservedGC, appliedPromo });
  } catch (err) {
    if (reservedGC?.card) releaseGiftCard(reservedGC.card, `Leg error: ${err.message}`);
    if (lockedAccount) {
      if (err.code === 'SESSION_EXPIRED') {
        lockedAccount.status = 'expired';
        lockedAccount.lastError = err.message;
      } else if (err.code === 'UPSTREAM_ERROR' || err.code === 'TIMEOUT' || err.code === 'RATE_LIMITED') {
        const mins = Math.max(1, Number(store.state.settings.bulkDefaults?.cooldownMinutesAfterFail || 15));
        lockedAccount.status = 'cooldown';
        lockedAccount.cooldownUntil = new Date(Date.now() + mins * 60_000).toISOString();
        lockedAccount.lastError = err.message;
      }
    }
    const nextStatus = err.code === 'CLOUDFRONT_BLOCKED' || err.code === 'SESSION_EXPIRED' || err.code === 'SESSION_REQUIRED' || err.code === 'PROXY_AUTH_FAILED'
      ? 'AWAITING_OTP_OR_ADMIN'
      : 'FAILED';
    pushLegLog(leg, nextStatus, `Live error: ${err.message}`, 'Order received — awaiting live confirmation');
    recomputeParentStatus(order);
    emitOrderUpdate(order, 'leg_update');
  } finally {
    if (lockedAccount) {
      busySessions.delete(lockedAccount.id);
      lockedAccount.runtimeOpen = false;
      lockedAccount.lastClosedAt = new Date().toISOString();
      closedSessionsCount += 1;
      store.saveSoon();
    }
  }
}

/**
 * Non-destructive cart builder for Admin verification: creates real Domino's cartId + live pricing
 * WITHOUT calling place-order.
 */
export async function buildCartForLeg(orderId, legId, { accountId = null, applyDefaultPromo = false, promoCode = '' } = {}) {
  const order = store.state.orders.find((o) => o.id === orderId);
  if (!order) throw new Error('Order not found');
  const leg = order.legs.find((l) => l.id === legId);
  if (!leg) throw new Error('Leg not found');
  if (leg.dominosOrderId) throw new Error('Order leg is already placed.');

  const used = new Set(order.legs.filter((l) => l.id !== legId).map((l) => l.assignedAccountId).filter(Boolean));
  let account = accountId ? store.state.accounts.find((a) => a.id === accountId) : null;
  if (!account && leg.assignedAccountId) {
    account = store.state.accounts.find((a) => a.id === leg.assignedAccountId && a.status === 'active' && a.sessionToken);
  }
  if (!account) account = pickAccountForLeg(leg.preferredCategory || 'any', used, order.userId);
  if (!account || !account.sessionToken) {
    const err = new Error('No active OTP-verified Domino\'s session available. Verify an OTP in Admin → Sessions & Live OTP first.');
    err.code = 'SESSION_REQUIRED';
    throw err;
  }

  busySessions.add(account.id);
  account.runtimeOpen = true;
  leg.assignedAccountId = account.id;
  leg.assignedAccountLabel = account.label;
  leg.assignedAccountCategory = account.category;
  try {
    const result = await buildLiveCartOnAccount(order, leg, account, {
      promoCode,
      applyDefaultPromo
    });
    if (!result.ok) {
      leg.cartError = result.error;
      pushLegLog(leg, 'FAILED', `Cart build error: ${result.error}`, 'Awaiting live confirmation');
      recomputeParentStatus(order);
      emitOrderUpdate(order, 'leg_update');
      return { ok: false, error: result.error, code: result.code || 'CART_BUILD_ERR', leg, addressValidation: leg.addressValidation || null, cartPayload: result.cartPayload };
    }
    leg.awaitingManualGiftCard = true;
    pushLegLog(
      leg,
      'AWAITING_OTP_OR_ADMIN',
      `Live cart built (#${leg.dominosCartId || 'ok'}, ₹${leg.liveCartGrandTotal}${leg.addressValidation?.ok ? ', address verified' : ''}). Ready for gift card or place-order.`,
      'Cart verified — awaiting final confirmation'
    );
    recomputeParentStatus(order);
    emitOrderUpdate(order, 'leg_update');
    return {
      ok: true,
      leg,
      cartSummary: leg.cartSummary,
      addressValidation: leg.addressValidation || null,
      cartPayload: result.cartPayload
    };
  } finally {
    busySessions.delete(account.id);
    account.runtimeOpen = false;
    account.lastClosedAt = new Date().toISOString();
    closedSessionsCount += 1;
    store.saveSoon();
  }
}

/**
 * Records a manually-applied Domino's gift card (for when no HAR REST apply endpoint is configured)
 * and optionally triggers place-order for the remaining amount (UPI / CASH / WALLET_ONLY).
 */
export async function applyManualGiftCardToLeg(
  orderId,
  legId,
  { giftCardId = null, appliedAmount = 0, placeRemaining = false, paymentMode = 'UPI' } = {}
) {
  const order = store.state.orders.find((o) => o.id === orderId);
  if (!order) throw new Error('Order not found');
  const leg = order.legs.find((l) => l.id === legId);
  if (!leg) throw new Error('Leg not found');
  if (leg.dominosOrderId) throw new Error('Order leg is already placed.');

  const amount = Math.max(0, Math.round(Number(appliedAmount || 0) * 100) / 100);
  if (amount <= 0) throw new Error('Applied gift card amount must be greater than ₹0.');

  const card = giftCardId
    ? store.state.giftCards.find((g) => g.id === giftCardId)
    : leg.hiddenGiftCardId
    ? store.state.giftCards.find((g) => g.id === leg.hiddenGiftCardId)
    : null;
  if (!card) throw new Error('Select a valid vault gift card.');
  if (amount > card.balance) {
    throw new Error(`Amount ₹${amount} exceeds card balance ₹${card.balance}.`);
  }

  if (!placeRemaining) {
    finalizeGiftCard(card, amount, order.id, leg.id);
    leg.hiddenGiftCardId = card.id;
    leg.hiddenGiftCardCode = card.code;
    leg.hiddenGiftCardAmount = amount;
    leg.manualGiftCardApplied = true;
    leg.awaitingManualGiftCard = false;
    pushLegLog(
      leg,
      'AWAITING_OTP_OR_ADMIN',
      `Manual gift card ****${card.code.slice(-4)} recorded (₹${amount}).`,
      'Payment applied — finalizing order'
    );
    recomputeParentStatus(order);
    emitOrderUpdate(order, 'leg_update');
    return { ok: true, placed: false, leg };
  }

  const account = store.state.accounts.find((a) => a.id === leg.assignedAccountId && a.status === 'active' && a.sessionToken);
  if (!account) {
    throw new Error('Assigned session is missing/expired. Build Cart Only with an active session before placing.');
  }
  if (!leg.liveCartGrandTotal || leg.liveCartGrandTotal <= 0 || !leg.dominosCartId) {
    throw new Error('No live Domino\'s cart exists yet. Click Build Cart Only first.');
  }

  // Reserve card until place-order actually confirms a real orderId (prevents deducting GC on failed place-order!)
  card.status = 'reserved';
  card.assignedOrderId = order.id;
  card.assignedLegId = leg.id;
  card.assignedAccountId = account.id;
  card.history.unshift({ at: new Date().toISOString(), event: 'RESERVED', note: `Reserved Rs ${amount} for manual GC + place-order on ${order.id} / ${leg.id}` });
  leg.hiddenGiftCardId = card.id;
  leg.hiddenGiftCardCode = card.code;
  leg.hiddenGiftCardAmount = amount;
  leg.manualGiftCardApplied = true;
  store.saveSoon();

  busySessions.add(account.id);
  account.runtimeOpen = true;
  try {
    const placeRes = await placeOrderForLeg(order, leg, account, {
      paymentMode,
      reservedGC: { card, applyAmount: amount }
    });
    if (placeRes?.placed) {
      leg.awaitingManualGiftCard = false;
    }
    return { ok: true, ...placeRes, leg };
  } catch (err) {
    releaseGiftCard(card, `Manual GC place-order failed: ${err.message}`);
    leg.hiddenGiftCardAmount = 0;
    leg.manualGiftCardApplied = false;
    leg.awaitingManualGiftCard = true;
    recomputeParentStatus(order);
    emitOrderUpdate(order, 'leg_update');
    throw err;
  } finally {
    busySessions.delete(account.id);
    account.runtimeOpen = false;
    account.lastClosedAt = new Date().toISOString();
    closedSessionsCount += 1;
    store.saveSoon();
  }
}

function normalizeTrackingStatus(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (!s) return null;
  if (/DELIVER|COMPLET/.test(s)) return 'DELIVERED';
  if (/OUT_FOR_DELIVERY|DISPATCH|EN_ROUTE|PICKED_UP|ON_THE_WAY/.test(s)) return 'OUT_FOR_DELIVERY';
  if (/PREPAR|BAKE|MAKE|KITCHEN|OVEN|PACK/.test(s)) return 'PREPARING';
  if (/CANCEL|REJECT/.test(s)) return 'CANCELLED';
  if (/PLAC|CONFIRM|ACCEPT|RECEIV/.test(s)) return 'ORDER_PLACED';
  return s;
}

export async function syncLiveOrderTracking(orderId) {
  const order = store.state.orders.find((o) => o.id === orderId);
  if (!order) throw new Error('Order not found');
  const results = [];
  for (const leg of order.legs) {
    if (!leg.dominosOrderId || !leg.assignedAccountId) continue;
    if (['DELIVERED', 'CANCELLED'].includes(leg.status)) continue;
    const acc = store.state.accounts.find((a) => a.id === leg.assignedAccountId);
    if (!acc?.sessionToken) {
      results.push({ legId: leg.id, ok: false, error: 'Assigned account has no active sessionToken' });
      continue;
    }
    try {
      const resp = await callDominosTool('track-live-order', { orderId: String(leg.dominosOrderId) }, acc, { userId: 'admin_bypass', skipStoreCapture: true });
      const d = resp.data || {};
      const nested = d.tracking || d.data || d.order || d;
      const mapped = normalizeTrackingStatus(nested.status || d.status || nested.orderStatus);
      if (mapped) {
        leg.status = mapped;
        leg.stepLabel =
          mapped === 'PREPARING'
            ? 'Preparing your order at Domino\'s store'
            : mapped === 'OUT_FOR_DELIVERY'
            ? 'Rider is on the way to your address'
            : mapped === 'DELIVERED'
            ? 'Delivered successfully'
            : mapped === 'CANCELLED'
            ? 'Order cancelled by store'
            : `Order confirmed (#${leg.dominosOrderId})`;
      }
      const eta = Number(nested.etaMinutes ?? nested.eta ?? d.etaMinutes ?? d.eta ?? 0);
      if (eta > 0) leg.etaMinutes = eta;
      const rName = nested.riderName || nested.rider?.name || nested.deliveryPartner?.name || d.riderName;
      const rPhone = nested.riderPhone || nested.riderNumber || nested.riderMobile || nested.rider?.phone || nested.rider?.mobile || nested.deliveryPartner?.phone || d.riderPhone || d.riderNumber;
      const mUrl = nested.mapUrl || nested.trackingUrl || nested.liveTrackingUrl || d.mapUrl || d.trackingUrl;
      const cReason = nested.cancellationReason || nested.cancelReason || d.cancellationReason;
      if (rName) leg.riderName = String(rName);
      if (rPhone) leg.riderPhone = String(rPhone).replace(/\s+/g, '');
      if (mUrl) leg.mapUrl = String(mUrl);
      if (cReason) leg.cancellationReason = String(cReason);
      leg.updatedAt = new Date().toISOString();
      leg.lastTrackedAt = leg.updatedAt;
      results.push({ legId: leg.id, ok: true, status: leg.status, riderPhone: leg.riderPhone || null });
    } catch (err) {
      results.push({ legId: leg.id, ok: false, error: err.message });
    }
  }
  recomputeParentStatus(order);
  order.updatedAt = new Date().toISOString();
  emitOrderUpdate(order, 'tracking_update');
  return results;
}

export async function dispatchOrderBatch(orderId, options = {}) {
  const order = store.state.orders.find((o) => o.id === orderId);
  if (!order) throw new Error('Order not found');
  if (activeBatches.has(orderId)) return { started: false, message: 'Batch is already running.' };

  pausedBatches.delete(orderId);
  activeBatches.add(orderId);

  const tuning = getRecommendedDispatchTuning();
  const concurrency = Math.max(1, Math.min(10, Number(options.concurrency || tuning.concurrency || 3)));
  const delayMs = Math.max(0, Math.min(5000, Number(options.delayMs ?? tuning.delayMs ?? 450)));
  const usedAccountIds = new Set(order.legs.map((l) => l.assignedAccountId).filter(Boolean));

  order.status = 'PROCESSING';
  emitOrderUpdate(order, 'batch_started');

  const pendingLegs = order.legs.filter((l) =>
    !l.dominosOrderId && ['PENDING_PAYMENT', 'PAYMENT_CONFIRMED', 'QUEUED', 'FAILED', 'AWAITING_OTP_OR_ADMIN'].includes(l.status)
  );
  queuedLegsCount += pendingLegs.length;
  for (const leg of pendingLegs) {
    pushLegLog(leg, 'QUEUED', `Queued (${tuning.viaProxy ? 'Proxy' : 'Direct'} · ${tuning.mode}, c=${concurrency}, ${delayMs}ms)`, 'Order queued for store confirmation');
  }
  emitOrderUpdate(order, 'batch_queued');

  (async () => {
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, pendingLegs.length || 1) }, async (_, workerIdx) => {
      await sleep(workerIdx * delayMs);
      while (cursor < pendingLegs.length) {
        if (pausedBatches.has(orderId)) break;
        const leg = pendingLegs[cursor++];
        if (!leg) break;
        queuedLegsCount = Math.max(0, queuedLegsCount - 1);
        await executeSingleLeg(order, leg, usedAccountIds);
        if (delayMs > 0) await sleep(delayMs);
      }
    });
    await Promise.all(workers);
    activeBatches.delete(orderId);
    queuedLegsCount = Math.max(0, queuedLegsCount - Math.max(0, pendingLegs.length - cursor));
    recomputeParentStatus(order);
    emitOrderUpdate(order, pausedBatches.has(orderId) ? 'batch_paused' : 'batch_finished');
  })().catch((err) => {
    console.error('Batch dispatch crashed:', err);
    activeBatches.delete(orderId);
  });

  return { started: true, concurrency, delayMs, queuedLegs: pendingLegs.length, tuning };
}

export function pauseBatch(orderId) {
  pausedBatches.add(orderId);
  return { paused: true, orderId };
}

export async function retryLeg(orderId, legId, forceAccountId = null) {
  const order = store.state.orders.find((o) => o.id === orderId);
  if (!order) throw new Error('Order not found');
  const leg = order.legs.find((l) => l.id === legId);
  if (!leg) throw new Error('Leg not found');
  if (leg.dominosOrderId || ['DELIVERED', 'CANCELLED'].includes(leg.status)) {
    throw new Error('This order leg is already placed, delivered, or cancelled and cannot be retried.');
  }
  leg.assignedAccountId = forceAccountId || null;
  leg.status = 'QUEUED';
  const used = new Set(order.legs.filter((l) => l.id !== legId).map((l) => l.assignedAccountId).filter(Boolean));
  await executeSingleLeg(order, leg, used);
  return leg;
}

export function isBatchActive(orderId) {
  return activeBatches.has(orderId);
}
