import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
const STORE_PATH = path.join(DATA_DIR, 'store.json');
const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || path.join(DATA_DIR, '..', 'uploads'));
const IS_EPHEMERAL_RENDER = Boolean(process.env.RENDER) && !process.env.DATA_DIR;

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

export { DATA_DIR, IS_EPHEMERAL_RENDER };

export function uid(prefix = 'id') {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function maskSecret(value, visibleEnd = 4) {
  if (!value) return '';
  const s = String(value);
  if (s.length <= visibleEnd) return '*'.repeat(s.length);
  return `${'*'.repeat(Math.min(8, s.length - visibleEnd))}${s.slice(-visibleEnd)}`;
}

// Completely clean initial state — ZERO fake users, ZERO fake sessions, ZERO fake promos, ZERO fake gift cards.
function defaultState() {
  return {
    settings: {
      mcpEndpoint: process.env.DOMINOS_MCP_URL || 'https://genai-prod-ext.dominos.co.in/order-mcp/mcp',
      proxyUrl: process.env.DOMINOS_PROXY_URL || '',
      proxyEnabled: Boolean(process.env.DOMINOS_PROXY_URL),
      speedMode: 'auto', // auto | turbo | balanced | safe
      menuAutoSync: true,
      menuTtlSeconds: 180,
      upiId: process.env.MERCHANT_UPI_ID || '',
      upiName: process.env.MERCHANT_UPI_NAME || "S Domino's Ordering",
      adminEmails: [
        ...(process.env.ADMIN_EMAILS ? process.env.ADMIN_EMAILS.split(',').map((e) => e.trim().toLowerCase()).filter(Boolean) : []),
        'parthgulyani7960@gmail.com'
      ],
      rateLimits: {
        userPerMinute: 30,
        globalPerMinute: 180,
        dailyProxyRequests: 5000,
        dailyProxyMB: 250,
        supportMsgsPerMinute: 6,
        supportImagesPerHour: 8
      },
      bulkDefaults: {
        concurrency: 3,
        delayMs: 450,
        idleCloseMinutes: 10,
        autoAssignSession: true,
        autoApplyPromo: true,
        autoApplyGiftCard: true,
        splitPerItemOrCombo: true,
        sessionStrategy: 'least_used', // least_used | round_robin | category_priority
        preferredCategoryOrder: ['fresh', 'used', 'old'],
        cooldownMinutesAfterFail: 15
      },
      webAdapters: {
        giftCardBalanceUrl: 'https://m.dominos.co.in/jfl-discovery-payment/en/dt/giftcard-balance',
        giftCardApplyUrl: '',
        giftCardMethod: 'POST',
        giftCardHeadersJson: '{}',
        logoutUrl: '',
        logoutMethod: 'POST',
        logoutHeadersJson: '{}'
      },
      imageProxyAllowedDomains: [
        'jflimages.co.in',
        'cdn.jflimages.co.in',
        'images.jflimages.co.in',
        'static.jflimages.co.in',
        'dominos.co.in',
        'images.dominos.co.in',
        'static.dominos.co.in',
        'api.dominos.co.in',
        'cloudfront.net',
        'amazonaws.com',
        'jubilantfoodworks.com',
        'jfl.co.in',
        'akamaized.net',
        'imgix.net'
      ],
      imageOverrides: {}
    },
    users: [],
    walletRequests: [],
    walletLedger: [],
    accounts: [],
    promos: [],
    giftCards: [],
    orders: [],
    menuCache: {},
    proxyLogs: [],
    proxyUsage: {
      date: new Date().toISOString().slice(0, 10),
      totalRequests: 0,
      totalBytes: 0,
      blockedCount: 0,
      byUser: {}
    },
    supportThreads: []
  };
}

class JsonStore {
  constructor() {
    this.state = this._load();
    this._saveTimer = null;
  }

  _load() {
    try {
      if (fs.existsSync(STORE_PATH)) {
        const raw = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
        const def = defaultState();
        return {
          ...def,
          ...raw,
          settings: {
            ...def.settings,
            ...(raw.settings || {}),
            rateLimits: { ...def.settings.rateLimits, ...(raw.settings?.rateLimits || {}) },
            bulkDefaults: { ...def.settings.bulkDefaults, ...(raw.settings?.bulkDefaults || {}) },
            webAdapters: { ...def.settings.webAdapters, ...(raw.settings?.webAdapters || {}) }
          }
        };
      }
    } catch (err) {
      console.error('Failed to read store.json, initializing clean real store:', err.message);
    }
    const fresh = defaultState();
    this._writeAtomic(fresh);
    return fresh;
  }

  _writeAtomic(data) {
    const tmp = `${STORE_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, STORE_PATH);
  }

  save() {
    clearTimeout(this._saveTimer);
    this._writeAtomic(this.state);
  }

  saveSoon() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      try {
        this._writeAtomic(this.state);
      } catch (err) {
        console.error('Async store save failed:', err.message);
      }
    }, 120);
  }

  resetToClean() {
    this.state = defaultState();
    this.save();
  }

  getTodayKey() {
    return new Date().toISOString().slice(0, 10);
  }

  ensureDailyUsage() {
    const today = this.getTodayKey();
    if (this.state.proxyUsage.date !== today) {
      this.state.proxyUsage = {
        date: today,
        totalRequests: 0,
        totalBytes: 0,
        blockedCount: 0,
        byUser: {}
      };
      for (const acc of this.state.accounts) acc.ordersToday = 0;
      this.saveSoon();
    }
    return this.state.proxyUsage;
  }

  addProxyLog(entry) {
    const usage = this.ensureDailyUsage();
    usage.totalRequests += 1;
    usage.totalBytes += entry.bytes || 0;
    if (entry.blocked) usage.blockedCount += 1;
    const uk = entry.userId || 'system';
    if (!usage.byUser[uk]) usage.byUser[uk] = { requests: 0, bytes: 0, blocked: 0 };
    usage.byUser[uk].requests += 1;
    usage.byUser[uk].bytes += entry.bytes || 0;
    if (entry.blocked) usage.byUser[uk].blocked += 1;

    this.state.proxyLogs.unshift({
      id: uid('plog'),
      at: new Date().toISOString(),
      ...entry
    });
    if (this.state.proxyLogs.length > 250) {
      this.state.proxyLogs.length = 250;
    }
    this.saveSoon();
  }

  sanitizeAccountForClient(acc) {
    return {
      id: acc.id,
      label: acc.label,
      phone: acc.phone,
      category: acc.category,
      categorySource: acc.categorySource || 'manual',
      menuOnly: Boolean(acc.menuOnly),
      classification: acc.classification || null,
      hasSession: Boolean(acc.sessionToken),
      sessionPreview: maskSecret(acc.sessionToken, 6),
      hasCartId: Boolean(acc.cartId),
      cartIdPreview: acc.cartId ? maskSecret(acc.cartId, 6) : '',
      selectedStoreName: acc.selectedStore?.name || acc.selectedStore?.storeId || '',
      status: acc.status,
      dailyOrderCap: acc.dailyOrderCap,
      ordersToday: acc.ordersToday,
      lastUsedAt: acc.lastUsedAt,
      lastClosedAt: acc.lastClosedAt || null,
      lastRefreshedAt: acc.lastRefreshedAt,
      runtimeOpen: Boolean(acc.runtimeOpen),
      walletBalance: acc.walletBalance,
      loyaltyPoints: acc.loyaltyPoints,
      lastError: acc.lastError,
      otpPending: acc.otpPending,
      createdAt: acc.createdAt
    };
  }

  sanitizeGiftCardForAdmin(gc) {
    return {
      ...gc,
      pinMasked: maskSecret(gc.pin, 2),
      pin: undefined
    };
  }

  // Strictly strips internal session tokens, account labels, hidden promo codes, and gift cards from user responses.
  sanitizeOrderForUser(order) {
    const legs = (order.legs || []).map((leg) => ({
      id: leg.id,
      index: leg.index,
      label: order.type === 'bulk' ? `Bundle #${leg.index}` : `Item Set #${leg.index}`,
      items: leg.items,
      itemTotal: leg.itemTotal,
      taxes: leg.taxes,
      payableTotal: leg.payableTotal,
      status: leg.status,
      stepLabel: leg.stepLabel,
      dominosOrderId: leg.dominosOrderId,
      cartSynced: Boolean(leg.dominosCartId),
      liveCartGrandTotal: leg.liveCartGrandTotal > 0 ? leg.liveCartGrandTotal : null,
      addressValidated: Boolean(leg.addressValidation?.ok),
      addressDeliverable: leg.addressValidation ? leg.addressValidation.deliverable !== false : null,
      cartError: leg.cartError ? 'Store cart sync needs attention' : null,
      etaMinutes: leg.etaMinutes,
      mapUrl: leg.mapUrl,
      riderName: leg.riderName,
      riderPhone: leg.riderPhone,
      cancellationReason: leg.cancellationReason,
      updatedAt: leg.updatedAt,
      timeline: (leg.timeline || []).map((t) => ({
        at: t.at,
        status: t.status,
        note: t.userNote || t.note
      }))
    }));
    return {
      id: order.id,
      orderCode: order.orderCode,
      type: order.type,
      bundleCount: order.batchSize,
      batchSize: order.batchSize,
      userId: order.userId,
      store: order.store,
      address: order.address,
      receiver: order.receiver,
      paymentMethod: order.paymentMethod,
      paymentStatus: order.paymentStatus,
      utr: order.utr,
      status: order.status,
      subtotal: order.subtotal,
      taxes: order.taxes,
      grandTotal: order.grandTotal,
      etaMinutes: order.etaMinutes,
      riderName: order.riderName,
      riderPhone: order.riderPhone,
      mapUrl: order.mapUrl,
      cancellationReason: order.cancellationReason,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
      legs
    };
  }

  adjustWallet(userId, delta, description, refId = '') {
    const user = this.state.users.find((u) => u.id === userId);
    if (!user) throw new Error('User not found');
    const next = Math.round((Number(user.walletBalance) + Number(delta)) * 100) / 100;
    if (next < 0) throw new Error('Insufficient wallet balance');
    user.walletBalance = next;
    const entry = {
      id: uid('led'),
      userId,
      type: delta >= 0 ? 'credit' : 'debit',
      amount: Math.abs(Math.round(Number(delta) * 100) / 100),
      balanceAfter: next,
      description,
      refId,
      createdAt: new Date().toISOString()
    };
    this.state.walletLedger.unshift(entry);
    if (this.state.walletLedger.length > 500) this.state.walletLedger.length = 500;
    this.save();
    return { user, entry };
  }
}

export const store = new JsonStore();
export { UPLOAD_DIR };
