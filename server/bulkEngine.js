import { EventEmitter } from 'node:events';
import { store, uid } from './store.js';
import { getRecommendedDispatchTuning } from './proxy.js';
import { callDominosTool, runGiftCardAdapter, closeMcpTransportSession } from './dominosClient.js';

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

function pickAccountForLeg(preferredCategory, usedIdsInBatch) {
  const now = Date.now();
  const pool = store.state.accounts.filter((a) => {
    if (a.status === 'cooldown' && a.cooldownUntil && Date.parse(a.cooldownUntil) <= now) {
      a.status = 'active';
      a.cooldownUntil = null;
    }
    return a.status === 'active' && a.sessionToken && !busySessions.has(a.id) && a.ordersToday < (a.dailyOrderCap || 5);
  });
  const notUsedYet = pool.filter((a) => !usedIdsInBatch.has(a.id));
  const candidates = notUsedYet.length ? notUsedYet : pool;
  if (!candidates.length) return null;

  if (preferredCategory && preferredCategory !== 'any') {
    const catMatch = candidates.find((a) => a.category === preferredCategory);
    if (catMatch) return catMatch;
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
  const lat = latitude !== null && latitude !== undefined && String(latitude).trim() !== '' ? String(latitude).trim() : '';
  const lng = longitude !== null && longitude !== undefined && String(longitude).trim() !== '' ? String(longitude).trim() : '';
  if (!sid) throw new Error('Missing storeId required to build Domino\'s cart.');
  if (!lat || !lng) throw new Error('Missing latitude/longitude required to build Domino\'s cart.');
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
    const toppings = (Array.isArray(it?.toppings) ? it.toppings : [])
      .filter((t) => t && t.skuId !== undefined && t.skuId !== null && String(t.skuId).trim() !== '')
      .map((t) => ({
        skuId: String(t.skuId).trim(),
        quantity: Math.max(1, Math.round(Number(t.quantity || 1)))
      }));
    const childItems = (Array.isArray(it?.childItems) ? it.childItems : [])
      .filter((ch) => ch && ch.groupId && ch.skuId)
      .map((ch) => ({
        groupId: String(ch.groupId).trim(),
        skuId: String(ch.skuId).trim(),
        quantity: Math.max(1, Math.round(Number(ch.quantity || 1)))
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
    latitude: lat,
    longitude: lng,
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
  const nested = cd.cart || cd.data?.cart || cd.data || cd;
  const cartId = String(
    cd.cartId || cd.cart_id || nested?.cartId || nested?.cart_id || cd.shoppingCartId || ''
  ).trim();
  const grandTotal =
    numOrNull(
      nested?.grandTotal ??
        nested?.payableAmount ??
        nested?.cartTotal ??
        nested?.netAmount ??
        nested?.netPayable ??
        nested?.total ??
        cd.grandTotal ??
        cd.payableAmount ??
        cd.cartTotal ??
        cd.netAmount ??
        cd.total
    ) || 0;
  const subTotal = numOrNull(nested?.subTotal ?? nested?.subtotal ?? nested?.itemTotal ?? cd.subTotal ?? cd.subtotal);
  const tax = numOrNull(nested?.gst ?? nested?.tax ?? nested?.taxes ?? nested?.totalTax ?? cd.gst ?? cd.tax);
  const discount = numOrNull(
    nested?.discount ?? nested?.totalDiscount ?? nested?.promoDiscount ?? cd.discount ?? cd.promoDiscount
  );
  const walletApplied = numOrNull(nested?.walletAmount ?? nested?.walletApplied ?? cd.walletApplied);
  const appliedPromo = String(
    nested?.appliedPromo?.code || nested?.appliedPromo || nested?.promoCode || cd.promoCode || ''
  ).trim();
  const itemsArr = nested?.items || nested?.cartItems || cd.items || [];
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
  const lat = order.address?.lat ?? order.store?.lat ?? null;
  const lng = order.address?.lng ?? order.store?.lng ?? null;
  if (!storeId) {
    try {
      const combosResp = await callDominosTool('get-combos', {}, account, {
        userId: 'admin_bypass',
        skipStoreCapture: true
      });
      const sid = combosResp.data?.storeId || combosResp.data?.data?.storeId || '';
      if (sid) storeId = String(sid).trim();
    } catch {
      // handled by explicit check below
    }
  }
  return { storeId, lat, lng };
}

async function buildLiveCartOnAccount(order, leg, account, { promoCode = '', applyDefaultPromo = true } = {}) {
  const { storeId, lat, lng } = await resolveStoreCoordsForOrder(order, account);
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

  const cartResp = await callDominosTool('initialize-shopping-cart', cartPayload, account, {
    userId: 'admin_bypass',
    skipStoreCapture: true
  });
  const cd = cartResp.data || {};
  const summary = extractCartSummary(cd);

  // Domino's may reject a promo/default-promo on combos; caller can inspect or retry cleanly without promo.
  if (!Number.isFinite(summary.grandTotal) || summary.grandTotal <= 0) {
    const inlineCartErr = String(cd.error || cd.message || "Domino's cart did not return a valid grandTotal.");
    return { ok: false, error: inlineCartErr, cartPayload, summary, rawData: cd };
  }

  leg.liveCartGrandTotal = summary.grandTotal;
  if (summary.cartId) {
    leg.dominosCartId = summary.cartId;
    account.cartId = summary.cartId;
  }
  leg.cartSummary = {
    ...summary,
    builtAt: new Date().toISOString(),
    promoSent: cartPayload.promoCode || null,
    applyDefaultPromo: cartPayload.applyDefaultPromo
  };
  leg.deliverySnapshot = {
    formattedAddress: order.address?.formattedAddress || `${order.address?.houseNo || ''}, ${order.address?.landmark || ''}`,
    addressType: order.address?.addressType || 'Home',
    receiverName: order.receiver?.name || '',
    receiverPhone: order.receiver?.phone || '',
    forSomeoneElse: Boolean(order.receiver?.forSomeoneElse)
  };

  // Bind store + address AFTER cartId exists (Domino's resolve-delivery-store requires cartId!)
  if (leg.dominosCartId) {
    try {
      const storeResp = await callDominosTool(
        'resolve-delivery-store',
        {
          cartId: leg.dominosCartId,
          storeId: cartPayload.storeId,
          latitude: cartPayload.latitude,
          longitude: cartPayload.longitude
        },
        account,
        { userId: 'admin_bypass', highLoadBoost: true, skipStoreCapture: true }
      );
      const resolvedSid =
        storeResp.data?.storeId ||
        storeResp.data?.selectedStore?.storeId ||
        storeResp.data?.response?.selectedStore?.storeId ||
        '';
      if (resolvedSid) leg.resolvedStoreId = String(resolvedSid);
    } catch (bindErr) {
      leg.cartSummary.storeBindWarning = String(bindErr.message || 'Could not confirm resolve-delivery-store');
    }
  }

  return { ok: true, cartPayload, summary, rawData: cd };
}

async function placeOrderForLeg(order, leg, account, { paymentMode = null, reservedGC = null, appliedPromo = null } = {}) {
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

  const placeResp = await callDominosTool(
    'place-order',
    {
      paymentMode: resolvedMode,
      price: remainingToPay > 0 ? remainingToPay : leg.liveCartGrandTotal,
      ...(leg.dominosCartId ? { cartId: leg.dominosCartId } : {}),
      ...(order.receiver?.name ? { customerName: order.receiver.name, receiverName: order.receiver.name } : {}),
      ...(order.receiver?.phone
        ? { customerMobile: order.receiver.phone, receiverMobile: order.receiver.phone, mobile: order.receiver.phone }
        : {}),
      ...(order.address?.formattedAddress ? { address: order.address.formattedAddress } : {})
    },
    account,
    { userId: 'admin_bypass', skipStoreCapture: true }
  );
  const d = placeResp.data || {};
  if (d.otpRequired || d.verificationRequired) {
    pushLegLog(leg, 'AWAITING_OTP_OR_ADMIN', "Domino's requested OTP/verification. Complete manually.", 'Order awaiting store confirmation');
    recomputeParentStatus(order);
    emitOrderUpdate(order, 'leg_update');
    return { placed: false, awaitingVerification: true };
  }
  const realOrderId = String(d.orderId || d.orderNumber || '').trim();
  if (!realOrderId) {
    const msg = String(d.error || d.message || "Domino's place-order returned no orderId.");
    throw new Error(msg);
  }

  leg.dominosOrderId = realOrderId;
  leg.awaitingManualGiftCard = false;
  leg.paymentQrUrl = d.publicUrl || d.qrUrl || null;
  leg.etaMinutes = Number(d.etaMinutes || d.eta || order.store?.etaMinutes || 0) || null;
  leg.mapUrl = d.mapUrl || d.trackingUrl || d.liveTrackingUrl || null;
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
      account = pickAccountForLeg(leg.preferredCategory || 'any', usedAccountIds);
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
    if (!buildRes.ok && (appliedPromo || !hasAvailableGc)) {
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
      throw new Error(buildRes.error);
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
  if (!account) account = pickAccountForLeg(leg.preferredCategory || 'any', used);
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
      return { ok: false, error: result.error, leg, cartPayload: result.cartPayload };
    }
    leg.awaitingManualGiftCard = true;
    pushLegLog(
      leg,
      'AWAITING_OTP_OR_ADMIN',
      `Live cart built (#${leg.dominosCartId || 'ok'}, ₹${leg.liveCartGrandTotal}). Ready for gift card or place-order.`,
      'Cart verified — awaiting final confirmation'
    );
    recomputeParentStatus(order);
    emitOrderUpdate(order, 'leg_update');
    return { ok: true, leg, cartSummary: leg.cartSummary, cartPayload: result.cartPayload };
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

  if (!placeRemaining) return { ok: true, placed: false, leg };

  const account = store.state.accounts.find((a) => a.id === leg.assignedAccountId && a.status === 'active' && a.sessionToken);
  if (!account) {
    throw new Error('Gift card recorded, but assigned session is missing/expired. Assign an active session before placing.');
  }
  if (!leg.liveCartGrandTotal || leg.liveCartGrandTotal <= 0) {
    throw new Error('Gift card recorded, but no live cart grandTotal exists yet. Click Build Cart Only first.');
  }
  busySessions.add(account.id);
  account.runtimeOpen = true;
  try {
    const placeRes = await placeOrderForLeg(order, leg, account, { paymentMode });
    return { ok: true, ...placeRes, leg };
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
    if (activeBatches.size === 0) closeMcpTransportSession();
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
