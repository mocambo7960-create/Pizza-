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

/**
 * 100% REAL Domino's MCP execution — ZERO fake order IDs, ZERO fake riders, ZERO simulated statuses.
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

    // 1. Live store resolution (strictly using order's own coordinates/address, never stale session store!)
    pushLegLog(leg, 'RESOLVING_STORE', `Calling live resolve-delivery-store`, 'Confirming store availability & pricing');
    emitOrderUpdate(order, 'leg_update');
    const orderLat = order.address?.lat ?? order.store?.lat ?? null;
    const orderLng = order.address?.lng ?? order.store?.lng ?? null;
    const storeResp = await callDominosTool(
      'resolve-delivery-store',
      orderLat != null && orderLng != null
        ? {
            latitude: String(orderLat),
            longitude: String(orderLng),
            ...(order.store?.storeId ? { storeId: String(order.store.storeId) } : {})
          }
        : { searchQuery: order.address?.landmark || order.address?.city },
      account,
      { userId: 'admin_bypass', highLoadBoost: true, skipStoreCapture: true }
    );
    const resolvedSid =
      storeResp.data?.storeId ||
      storeResp.data?.selectedStore?.storeId ||
      storeResp.data?.response?.selectedStore?.storeId ||
      order.store?.storeId ||
      '';
    if (resolvedSid) leg.resolvedStoreId = String(resolvedSid);
    leg.deliverySnapshot = {
      formattedAddress: order.address?.formattedAddress || `${order.address?.houseNo || ''}, ${order.address?.landmark || ''}`,
      addressType: order.address?.addressType || 'Home',
      receiverName: order.receiver?.name || '',
      receiverPhone: order.receiver?.phone || '',
      forSomeoneElse: Boolean(order.receiver?.forSomeoneElse)
    };

    // 2. Hidden promo rule lookup (internal only)
    let appliedPromo = null;
    if (store.state.settings.bulkDefaults.autoApplyPromo) {
      const match = selectBestHiddenPromo(account.category, leg.itemTotal);
      if (match) {
        appliedPromo = match;
        leg.hiddenPromoCode = match.promo.code;
        leg.hiddenPromoDiscount = match.savings;
        pushLegLog(leg, 'APPLYING_PROMO', `Matched hidden promo ${match.promo.code}`, 'Preparing your cart');
      }
    }

    // 3. Live cart initialization (exact Domino's India MCP schema!)
    pushLegLog(leg, 'BUILDING_CART', `Calling live initialize-shopping-cart (${leg.items.length} customized item(s))`, 'Building your customized cart');
    emitOrderUpdate(order, 'leg_update');
    const resolvedLat = order.address?.lat ?? order.store?.lat ?? '';
    const resolvedLng = order.address?.lng ?? order.store?.lng ?? '';
    const cartResp = await callDominosTool(
      'initialize-shopping-cart',
      {
        storeId: String(leg.resolvedStoreId || order.store?.storeId || ''),
        latitude: String(resolvedLat),
        longitude: String(resolvedLng),
        cartItems: {
          cartItems: leg.items.map((it) => ({
            skuId: String(it.variantSkuId || it.skuId),
            sizeId: String(it.sizeId || 2),
            menuType: ['MAIN', 'DYNAMIC_COMBO', 'LOYALTY'].includes(it.menuType) ? it.menuType : 'MAIN',
            quantity: Math.max(1, Number(it.quantity || 1)),
            toppings: (Array.isArray(it.toppings) ? it.toppings : []).map((t) => ({
              skuId: String(t.skuId),
              quantity: Math.max(1, Number(t.quantity || 1))
            })),
            childItems: (Array.isArray(it.childItems) ? it.childItems : []).map((ch) => ({
              groupId: String(ch.groupId),
              skuId: String(ch.skuId),
              quantity: Math.max(1, Number(ch.quantity || 1))
            }))
          }))
        },
        ...(appliedPromo?.promo?.code ? { promoCode: appliedPromo.promo.code } : {}),
        applyDefaultPromo: !appliedPromo,
        useWallet: false
      },
      account,
      { userId: 'admin_bypass', skipStoreCapture: true }
    );
    const cd = cartResp.data || {};
    const liveTotal = Number(
      cd.grandTotal ??
        cd.payableAmount ??
        cd.cartTotal ??
        cd.netAmount ??
        cd.total ??
        cd.cart?.grandTotal ??
        cd.cart?.total ??
        cd.data?.grandTotal ??
        0
    );
    if (!Number.isFinite(liveTotal) || liveTotal <= 0) {
      const inlineCartErr = cd.error || cd.message || 'Domino\'s cart did not return a valid grandTotal.';
      throw new Error(String(inlineCartErr));
    }
    leg.liveCartGrandTotal = liveTotal;
    if (cd.cartId || cd.cart?.cartId) {
      leg.dominosCartId = String(cd.cartId || cd.cart.cartId);
    }

    // 4. Live gift card apply (if configured & available)
    if (store.state.settings.bulkDefaults.autoApplyGiftCard) {
      reservedGC = reserveGiftCardForLeg(leg.liveCartGrandTotal, order.id, leg.id, account.id);
      if (reservedGC) {
        leg.hiddenGiftCardId = reservedGC.card.id;
        leg.hiddenGiftCardCode = reservedGC.card.code;
        leg.hiddenGiftCardAmount = reservedGC.applyAmount;
        if (!store.state.settings.webAdapters?.giftCardApplyUrl) {
          releaseGiftCard(reservedGC.card, 'Gift card apply REST endpoint not configured; paused for admin.');
          pushLegLog(leg, 'AWAITING_OTP_OR_ADMIN', 'Configure Gift Card Apply URL in Connections & Proxy or apply manually.', 'Order received — finalizing payment');
          recomputeParentStatus(order);
          emitOrderUpdate(order, 'leg_update');
          return;
        }
        const gcRes = await runGiftCardAdapter({
          action: 'apply',
          code: reservedGC.card.code,
          pin: reservedGC.card.pin,
          amount: reservedGC.applyAmount,
          orderId: order.id
        });
        if (!gcRes.ok) {
          releaseGiftCard(reservedGC.card, gcRes.message || `Adapter HTTP ${gcRes.status}`);
          leg.hiddenGiftCardAmount = 0;
          pushLegLog(leg, 'AWAITING_OTP_OR_ADMIN', `Gift card apply failed: ${gcRes.message || gcRes.status}`, 'Order received — finalizing payment');
          recomputeParentStatus(order);
          emitOrderUpdate(order, 'leg_update');
          return;
        }
      }
    }

    // 5. Live place-order call (forwards address/receiver fields ONLY when accepted by Domino's schema!)
    const gcApplied = reservedGC?.applyAmount || 0;
    const remainingToPay = Math.max(0, Math.round((leg.liveCartGrandTotal - gcApplied) * 100) / 100);
    pushLegLog(leg, 'PLACING_ORDER', 'Calling live place-order on Domino\'s India MCP', 'Confirming order with store');
    emitOrderUpdate(order, 'leg_update');
    const placeResp = await callDominosTool(
      'place-order',
      {
        paymentMode: remainingToPay <= 0 ? 'WALLET_ONLY' : 'UPI',
        price: remainingToPay > 0 ? remainingToPay : leg.liveCartGrandTotal,
        ...(leg.dominosCartId ? { cartId: leg.dominosCartId } : {}),
        ...(order.receiver?.name ? { customerName: order.receiver.name, receiverName: order.receiver.name } : {}),
        ...(order.receiver?.phone ? { customerMobile: order.receiver.phone, receiverMobile: order.receiver.phone, mobile: order.receiver.phone } : {}),
        ...(order.address?.formattedAddress ? { address: order.address.formattedAddress } : {})
      },
      account,
      { userId: 'admin_bypass', skipStoreCapture: true }
    );
    const d = placeResp.data || {};
    if (d.otpRequired || d.verificationRequired) {
      pushLegLog(leg, 'AWAITING_OTP_OR_ADMIN', 'Domino\'s requested OTP/verification. Complete manually.', 'Order awaiting store confirmation');
      recomputeParentStatus(order);
      emitOrderUpdate(order, 'leg_update');
      return;
    }
    const realOrderId = String(d.orderId || d.orderNumber || '').trim();
    if (!realOrderId) {
      throw new Error('Domino\'s place-order returned no orderId.');
    }

    leg.dominosOrderId = realOrderId;
    leg.paymentQrUrl = d.publicUrl || d.qrUrl || null;
    leg.etaMinutes = Number(d.etaMinutes || d.eta || order.store?.etaMinutes || 0) || null;
    leg.mapUrl = d.mapUrl || d.trackingUrl || d.liveTrackingUrl || null;
    if (appliedPromo?.promo) appliedPromo.promo.usesCount += 1;
    if (reservedGC?.card) finalizeGiftCard(reservedGC.card, reservedGC.applyAmount, order.id, leg.id);
    account.ordersToday = (account.ordersToday || 0) + 1;

    pushLegLog(leg, 'ORDER_PLACED', `Live order confirmed #${realOrderId}`, `Order confirmed (#${realOrderId})`);
    recomputeParentStatus(order);
    emitOrderUpdate(order, 'leg_update');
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
