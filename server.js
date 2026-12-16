const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const querystring = require('querystring');

// --- ZERO-DEPENDENCY .ENV LOADER ---
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, 'utf8').split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx > 0) {
        const key = trimmed.slice(0, eqIdx).trim();
        let val = trimmed.slice(eqIdx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        if (!process.env[key]) {
          process.env[key] = val;
        }
      }
    }
  }
} catch (_) {}
const { sendTicketReceipt, sendTestEmail } = require('./email');
const { sendSmsReceipt, sendTestSms } = require('./sms');

// --- TWILIO CONFIGURATION (can also be set via admin dashboard) ---
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID || '';
const TWILIO_AUTH_TOKEN  = process.env.TWILIO_AUTH_TOKEN  || '';
const TWILIO_FROM_NUMBER = process.env.TWILIO_FROM_NUMBER || '';

const PORT = process.env.PORT || 3000;
const DB_PATH = path.join(__dirname, 'tickets.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

// --- STRIPE CONFIGURATION ---
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
const STRIPE_PUBLISHABLE_KEY = process.env.STRIPE_PUBLISHABLE_KEY || '';
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const BASE_URL = process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || 'https://banda-night-2026-1.onrender.com';

function getStripeConfig(db) {
  const secretKey = (db?.config?.stripe?.secretKey || process.env.STRIPE_SECRET_KEY || '').trim();
  const publishableKey = (db?.config?.stripe?.publishableKey || process.env.STRIPE_PUBLISHABLE_KEY || '').trim();
  const webhookSecret = (db?.config?.stripe?.webhookSecret || process.env.STRIPE_WEBHOOK_SECRET || '').trim();
  return {
    secretKey,
    publishableKey,
    webhookSecret,
    configured: Boolean(secretKey && !secretKey.includes('REPLACE')),
  };
}

/**
 * Call the Stripe REST API directly (zero npm dependencies).
 * Mirrors the stripe npm SDK pattern but via native https.
 */
function stripeRequest(method, path, body, apiVersion) {
  return new Promise((resolve, reject) => {
    const isGet = method === 'GET';
    // For GET requests with body params, append as query string
    const queryStr = (isGet && body && Object.keys(body).length)
      ? '?' + new URLSearchParams(flattenForStripe(body)).toString()
      : '';
    const payload = !isGet && body ? new URLSearchParams(flattenForStripe(body)).toString() : '';
    const headers = {
      'Authorization': `Bearer ${getStripeConfig(loadDB()).secretKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(payload),
    };
    if (apiVersion) {
      headers['Stripe-Version'] = apiVersion;
    }
    const req = https.request({
      hostname: 'api.stripe.com',
      path: path + queryStr,
      method,
      headers,
      timeout: 15000,
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(parsed);
          else reject(new Error(parsed.error?.message || `Stripe HTTP ${res.statusCode}`));
        } catch (e) { reject(new Error(`Stripe parse error: ${data}`)); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Stripe request timed out')); });
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * Ensure a Stripe Product exists for the given tier (Managed Payments flow).
 * Creates the product with tax_code txcd_10103100 (digital/event admission).
 * Caches the returned default_price ID in db.config.stripePrices[tierName].
 */
/**
 * Create or retrieve a Stripe Product for a given tier.
 * Uses inline price_data per checkout session so each tier has the correct price.
 */
async function getStripeLineItem(tierName, priceInDollars, quantity = 1) {
  // Use inline price_data so each tier gets the correct price dynamically
  return {
    price_data: {
      currency: 'usd',
      unit_amount: Math.round(priceInDollars * 100), // Convert dollars to cents
      product_data: {
        name: `Banda Night 2027 — ${tierName} Admission`,
        description: 'Sigma Lambda Beta · Sigma Gamma Chapter · Saturday, January 9th, 2027 · Doors 9:00 PM PST',
      },
    },
    quantity: Math.max(1, Math.min(2, parseInt(quantity, 10) || 1)),
  };
}

function parseOrderQuantity(raw) {
  const n = parseInt(raw, 10);
  if (Number.isNaN(n) || n < 1) return 1;
  return Math.min(2, n);
}

function buildOrderTickets({
  qty,
  buyerName,
  guestName = '',
  buyerEmail,
  buyerPhone = '',
  tier,
  paymentStatus,
  method,
  emailStatus,
  stripeSessionId = null,
}) {
  const now = new Date().toISOString();
  const orderGroupId = qty > 1 ? ('ORD-' + crypto.randomBytes(5).toString('hex').toUpperCase()) : null;
  const cleanGuest = (guestName || '').trim();
  const tickets = [];

  for (let i = 0; i < qty; i++) {
    const attendeeName = i === 0
      ? buyerName
      : (cleanGuest || `${buyerName} (Guest ${i + 1})`);
    const ticket = {
      ticketId: 'SLB-' + crypto.randomBytes(6).toString('hex').toUpperCase(),
      securityToken: crypto.randomBytes(16).toString('hex'),
      buyerName: attendeeName,
      buyerEmail,
      buyerPhone,
      tier: tier.name,
      price: tier.price,
      cardBrand: '',
      cardLast4: '',
      purchasedAt: now,
      checkedIn: false,
      checkedInAt: null,
      paymentStatus,
      method,
      emailStatus,
      emailSentAt: null,
      emailError: null,
    };
    if (orderGroupId) {
      ticket.orderGroupId = orderGroupId;
      ticket.orderSize = qty;
      ticket.orderIndex = i + 1;
      ticket.orderTotal = tier.price * qty;
    }
    if (stripeSessionId) ticket.stripeSessionId = stripeSessionId;
    tickets.push(ticket);
  }
  return { orderGroupId, tickets };
}

function updateOrderTicketFields(ticketIds, updates) {
  const idSet = new Set(ticketIds);
  return withDBLock((lockedDb) => {
    let changed = false;
    for (const t of lockedDb.tickets || []) {
      if (idSet.has(t.ticketId)) {
        Object.assign(t, updates);
        changed = true;
      }
    }
    if (changed) saveDB(lockedDb);
  }).catch(err => console.error('[DB Lock] updateOrderTicketFields error:', err));
}

function finalizeStripeSessionTickets(db, session, cardBrand, cardLast4) {
  if (!db.pendingSessions) db.pendingSessions = {};
  const sessionId = session.id;
  const existing = (db.tickets || []).filter(t => t.stripeSessionId === sessionId);
  if (existing.length > 0) {
    let updated = false;
    for (const t of existing) {
      if (t.paymentStatus !== 'PAID') {
        t.paymentStatus = 'PAID';
        t.paidAt = t.paidAt || new Date().toISOString();
        updated = true;
      }
      if (cardBrand && !t.cardBrand) { t.cardBrand = cardBrand; updated = true; }
      if (cardLast4 && !t.cardLast4) { t.cardLast4 = cardLast4; updated = true; }
    }
    if (updated) saveDB(db);
    return { tickets: existing, created: false };
  }

  const pending = db.pendingSessions[sessionId];
  const now = new Date().toISOString();
  let createdTickets = [];

  if (pending && Array.isArray(pending.tickets) && pending.tickets.length > 0) {
    createdTickets = pending.tickets.map(pt => ({
      ...pt,
      securityToken: pt.securityToken || crypto.randomBytes(16).toString('hex'),
      purchasedAt: pt.purchasedAt || now,
      paymentStatus: 'PAID',
      paidAt: now,
      cardBrand: cardBrand || pt.cardBrand || '',
      cardLast4: cardLast4 || pt.cardLast4 || '',
      stripeSessionId: sessionId,
      method: 'CARD',
      emailStatus: 'SENDING',
    }));
  } else if (pending) {
    createdTickets = [{
      ...pending,
      securityToken: pending.securityToken || crypto.randomBytes(16).toString('hex'),
      purchasedAt: pending.purchasedAt || now,
      paymentStatus: 'PAID',
      paidAt: now,
      cardBrand: cardBrand || pending.cardBrand || '',
      cardLast4: cardLast4 || pending.cardLast4 || '',
      stripeSessionId: sessionId,
      method: 'CARD',
      emailStatus: 'SENDING',
    }];
  } else {
    const curTier = getCurrentTierInfo(db).currentTier;
    const paidDollars = session.amount_total ? Math.round(session.amount_total / 100) : curTier.price;
    const inferredQty = curTier.price > 0 ? Math.max(1, Math.min(2, Math.round(paidDollars / curTier.price) || 1)) : 1;
    createdTickets = buildOrderTickets({
      qty: inferredQty,
      buyerName: session.customer_details?.name || 'Attendee',
      buyerEmail: (session.customer_details?.email || '').toLowerCase(),
      tier: curTier,
      paymentStatus: 'PAID',
      method: 'CARD',
      emailStatus: 'SENDING',
      stripeSessionId: sessionId,
    }).tickets.map(t => ({ ...t, paidAt: now, cardBrand, cardLast4 }));
  }

  db.tickets.push(...createdTickets);
  delete db.pendingSessions[sessionId];
  saveDB(db);
  return { tickets: createdTickets, created: true };
}

function dispatchOrderNotifications(tickets, emailConfig, smsConfig) {
  if (!tickets || !tickets.length) return;
  const ids = tickets.map(t => t.ticketId);
  sendTicketReceipt(tickets, {
    ...emailConfig,
    venmoUsername: smsConfig?.venmoUsername || VENMO_USERNAME,
  }, BASE_URL)
    .then(r => updateOrderTicketFields(ids, {
      emailStatus: r.simulated ? 'SIMULATED' : 'SENT',
      emailSentAt: new Date().toISOString(),
      emailProvider: r.provider || 'simulated',
    }))
    .catch(e => updateOrderTicketFields(ids, {
      emailStatus: 'FAILED',
      emailError: e.message,
    }));

  if (tickets[0].buyerPhone) {
    sendSmsReceipt(tickets[0], smsConfig, BASE_URL)
      .then(r => { if (!r.skipped) updateOrderTicketFields(ids, { smsStatus: 'SENT', smsSentAt: new Date().toISOString() }); })
      .catch(e => updateOrderTicketFields(ids, { smsStatus: 'FAILED', smsError: e.message }));
  }
}

/**
 * Verify a Stripe webhook signature using HMAC-SHA256.
 * Returns the parsed event or throws on invalid signature.
 */
function constructStripeEvent(rawBody, signature, secret) {
  // Stripe signature format: t=timestamp,v1=hmac,...
  const parts = {};
  signature.split(',').forEach(p => { const [k, v] = p.split('='); parts[k] = v; });
  const timestamp = parts.t;
  const v1 = parts.v1;
  if (!timestamp || !v1) throw new Error('Invalid Stripe-Signature header');

  // Replay attack prevention: reject events older than 5 minutes
  const tolerance = 300;
  if (Math.abs(Date.now() / 1000 - parseInt(timestamp, 10)) > tolerance) {
    throw new Error('Stripe webhook timestamp too old');
  }

  const signedPayload = `${timestamp}.${rawBody}`;
  const expected = crypto.createHmac('sha256', secret).update(signedPayload).digest('hex');
  if (expected !== v1) throw new Error('Stripe webhook signature mismatch');

  return JSON.parse(rawBody);
}

/** Flatten nested objects for Stripe's form-encoded API (e.g. line_items[0][price]) */
function flattenForStripe(obj, prefix = '') {
  const result = {};
  for (const [key, val] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}[${key}]` : key;
    if (val !== null && val !== undefined && typeof val === 'object' && !Array.isArray(val)) {
      Object.assign(result, flattenForStripe(val, fullKey));
    } else if (Array.isArray(val)) {
      val.forEach((item, i) => {
        if (typeof item === 'object') {
          Object.assign(result, flattenForStripe(item, `${fullKey}[${i}]`));
        } else {
          result[`${fullKey}[${i}]`] = item;
        }
      });
    } else if (val !== null && val !== undefined) {
      result[fullKey] = String(val);
    }
  }
  return result;
}

// --- VENMO CONFIGURATION ---
// Default Venmo username if not set in config
let VENMO_USERNAME = process.env.VENMO_USERNAME || 'Betas_UCSB';

// --- DATABASE HELPERS (PostgreSQL when DATABASE_URL is set, local JSON fallback) ---
let pgModule = null;
try { pgModule = require('pg'); } catch (_) { pgModule = null; }

let pgPool = null;
let _dbCache = null;
let _pgWriteQueue = Promise.resolve();
let _pgError = null;

function normalizeDB(data) {
  const out = data && typeof data === 'object' ? data : {};
  if (!Array.isArray(out.tickets)) out.tickets = [];
  if (!out.pendingSessions || typeof out.pendingSessions !== 'object') out.pendingSessions = {};
  if (!out.config || typeof out.config !== 'object') out.config = { venmoUsername: VENMO_USERNAME };
  return out;
}

function loadDBFromFile() {
  try {
    if (!fs.existsSync(DB_PATH)) {
      const initial = normalizeDB({ tickets: [], pendingSessions: {}, config: { venmoUsername: VENMO_USERNAME } });
      fs.writeFileSync(DB_PATH, JSON.stringify(initial, null, 2));
      return initial;
    }
    const data = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
    return normalizeDB(data);
  } catch (err) {
    console.error('Error reading local database:', err);
    return normalizeDB({});
  }
}

async function initDB() {
  _dbCache = loadDBFromFile();
  const dbUrl = (process.env.DATABASE_URL || '').trim();
  if (!dbUrl) {
    console.log('[DB] Running in local file mode (DATABASE_URL not set).');
    return;
  }
  if (!pgModule) {
    _pgError = 'pg package not installed';
    console.error('[DB] DATABASE_URL is set, but `pg` package is not installed. Run `npm install`.');
    return;
  }

  const { Pool } = pgModule;
  const preferSsl = dbUrl.includes('.render.com') || dbUrl.includes('sslmode=require') || dbUrl.includes('supabase') || dbUrl.includes('neon.tech');

  async function tryConnect(useSsl) {
    const candidate = new Pool({
      connectionString: dbUrl,
      ssl: useSsl ? { rejectUnauthorized: false } : false,
      max: 5,
      connectionTimeoutMillis: 8000,
    });
    await candidate.query(`
      CREATE TABLE IF NOT EXISTS app_state (
        id TEXT PRIMARY KEY,
        data JSONB NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    return candidate;
  }

  try {
    try {
      pgPool = await tryConnect(preferSsl);
    } catch (firstErr) {
      // Retry with opposite SSL setting (covers internal vs external Render Postgres URLs)
      pgPool = await tryConnect(!preferSsl);
    }

    const res = await pgPool.query('SELECT data FROM app_state WHERE id = $1', ['main']);
    if (res.rows.length > 0 && res.rows[0].data) {
      _dbCache = normalizeDB(res.rows[0].data);
      try { fs.writeFileSync(DB_PATH, JSON.stringify(_dbCache, null, 2)); } catch (_) {}
      console.log(`[DB] Connected to PostgreSQL — loaded ${_dbCache.tickets.length} tickets.`);
    } else {
      await pgPool.query(
        'INSERT INTO app_state (id, data, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (id) DO UPDATE SET data = $2::jsonb, updated_at = NOW()',
        ['main', JSON.stringify(_dbCache)]
      );
      console.log(`[DB] Connected to PostgreSQL — seeded ${_dbCache.tickets.length} tickets from file.`);
    }
    _pgError = null;
  } catch (err) {
    _pgError = err.message;
    console.error('[DB] PostgreSQL connection failed, falling back to local file:', err.message);
    if (pgPool) {
      try { await pgPool.end(); } catch (_) {}
      pgPool = null;
    }
  }
}

function loadDB() {
  if (_dbCache) return _dbCache;
  _dbCache = loadDBFromFile();
  return _dbCache;
}

function saveDB(db) {
  const normalized = normalizeDB(db);
  _dbCache = normalized;
  try {
    fs.writeFileSync(DB_PATH, JSON.stringify(normalized, null, 2));
  } catch (err) {
    console.error('Error saving local database:', err);
  }
  if (pgPool) {
    const snapshot = JSON.stringify(normalized);
    const writePromise = _pgWriteQueue.then(() =>
      pgPool.query(
        'INSERT INTO app_state (id, data, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (id) DO UPDATE SET data = $2::jsonb, updated_at = NOW()',
        ['main', snapshot]
      )
    );
    _pgWriteQueue = writePromise.catch(err => {
      _pgError = err.message;
      console.error('[DB] PostgreSQL write error:', err.message);
    });
  }
}

// --- WRITE MUTEX ---
// Prevents race conditions when multiple users purchase simultaneously.
// All write operations are queued and executed one at a time.
let _dbLockQueue = Promise.resolve();

/**
 * withDBLock(fn) — runs fn() exclusively, queuing any concurrent callers.
 * fn receives loadDB() and if pgPool is enabled, waits for Postgres persistence before releasing.
 */
function withDBLock(fn) {
  const result = _dbLockQueue.then(async () => {
    const db = loadDB();
    const val = await Promise.resolve(fn(db));
    if (pgPool) {
      await _pgWriteQueue;
    }
    return val;
  });
  // Always keep the shared queue resolved so one rejected write never poisons subsequent callers
  _dbLockQueue = result.catch((err) => {
    console.error('[DB Lock] Locked operation error:', err.message);
  });
  return result;
}

function updateTicketFields(ticketId, updates) {
  return withDBLock((lockedDb) => {
    const t = (lockedDb.tickets || []).find(x => x.ticketId === ticketId);
    if (t) {
      Object.assign(t, updates);
      saveDB(lockedDb);
    }
  }).catch(err => console.error('[DB Lock] updateTicketFields error:', err));
}

// --- TIER CONFIGURATION ---
const TIERS = [
  { id: 'early', name: 'Early Bird', limit: 100, price: 15, desc: 'First 100 tickets' },
  { id: 'standard', name: 'Standard Tier', limit: 140, price: 20, desc: 'General admission release' },
  { id: 'late', name: 'Late Entry', limit: 400, price: 25, desc: 'Final ticket release' },
];

function getCurrentTierInfo(db) {
  // Only count PAID tickets toward tier capacity.
  // VENMO_PENDING tickets reserve a slot temporarily but do NOT fill the tier —
  // so the tier only closes once real payments are confirmed by admin.
  const activeTickets = (db.tickets || []).filter(t => t.paymentStatus === 'PAID');
  const totalSold = activeTickets.length;

  // maxActiveTierIndex: highest tier index manually unlocked (default 0 = Early Bird only)
  // minTierIndex: lowest tier index still open (allows closing an earlier tier before its cap)
  const rawMax = typeof db.config?.maxActiveTierIndex === 'number'
    ? db.config.maxActiveTierIndex
    : 0;
  const rawMin = typeof db.config?.minTierIndex === 'number'
    ? db.config.minTierIndex
    : 0;
  const maxActiveTierIndex = Math.max(0, Math.min(TIERS.length - 1, rawMax));
  const minTierIndex = Math.max(0, Math.min(TIERS.length - 1, rawMin));
  const startIdx = Math.max(minTierIndex, maxActiveTierIndex);

  // Count paid tickets per tier starting at startIdx so closing Early Bird or dropping the next tier
  // permanently closes previous tiers and gives the new tier its full configured capacity.
  for (let i = startIdx; i < TIERS.length; i++) {
    const tier = TIERS[i];
    const paidInTier = activeTickets.filter(t => (t.tier || 'Early Bird') === tier.name).length;

    if (paidInTier < tier.limit) {
      const tierPaused = i > maxActiveTierIndex;
      const remaining = tier.limit === Infinity ? 'Unlimited' : (tier.limit - paidInTier);
      const tierProgressPct = tier.limit === Infinity
        ? 0
        : Math.min(100, Math.round((paidInTier / tier.limit) * 100));
      return {
        currentTier: tier,
        tierIndex: i,
        ticketsSold: totalSold,
        paidInTier,
        remainingInTier: tierPaused ? 0 : remaining,
        tierProgressPct: tierPaused ? 0 : tierProgressPct,
        tierPaused,          // true = current tier is Coming Soon / awaiting drop
        maxActiveTierIndex,
        minTierIndex,
        tiers: TIERS.map((t, idx) => ({
          ...t,
          isCurrent: idx === i && !tierPaused,
          isSoldOut: idx < i,
          isUpcoming: idx > i || (idx === i && tierPaused),
          isLocked: idx > maxActiveTierIndex,
        })),
      };
    }
  }

  // All tiers exhausted (sold out completely)
  const last = TIERS[TIERS.length - 1];
  const lastPaid = activeTickets.filter(t => t.tier === last.name).length;
  return {
    currentTier: last,
    tierIndex: TIERS.length - 1,
    ticketsSold: totalSold,
    paidInTier: lastPaid,
    remainingInTier: 0,
    tierProgressPct: 100,
    tierPaused: true,
    allSoldOut: true,
    maxActiveTierIndex,
    minTierIndex,
    tiers: TIERS.map((t) => ({
      ...t,
      isCurrent: false,
      isSoldOut: true,
      isUpcoming: false,
      isLocked: false,
    })),
  };
}

// Simple Luhn validator for card check
function isValidCardNumber(num) {
  const cleaned = (num || '').replace(/\D/g, '');
  if (cleaned.length < 13 || cleaned.length > 19) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = cleaned.length - 1; i >= 0; i--) {
    let digit = parseInt(cleaned.charAt(i), 10);
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function detectCardBrand(num) {
  const cleaned = (num || '').replace(/\D/g, '');
  if (/^4/.test(cleaned)) return 'Visa';
  if (/^(5[1-5]|222[1-9]|22[3-9]|2[3-6]|27[01]|2720)/.test(cleaned)) return 'Mastercard';
  if (/^3[47]/.test(cleaned)) return 'Amex';
  if (/^6(?:011|5)/.test(cleaned)) return 'Discover';
  return 'Credit Card';
}

// MIME dictionary
const MIME = {
  '.html': 'text/html; charset=UTF-8',
  '.css': 'text/css; charset=UTF-8',
  '.js': 'application/javascript; charset=UTF-8',
  '.json': 'application/json; charset=UTF-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
};

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      req.rawBody = raw;
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        resolve({});
      }
    });
    req.on('error', reject);
  });
}

// --- SERVER INSTANCE ---
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = url.pathname;

  // Add standard security & caching headers
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  // --- SITE LOCK / MAINTENANCE MODE HELPERS ---
  function isSiteLocked(db) {
    if (process.env.SITE_LOCKED === 'false') return false;
    if (process.env.SITE_LOCKED === 'true') return true;
    return db?.config?.siteLocked !== false;
  }

  function hasPreviewAccess(req, url, db) {
    const activePin = (process.env.ADMIN_PIN || db?.config?.adminPin || 'betas1986').trim();
    const previewParam = (url.searchParams.get('preview') || '').trim();
    if (previewParam && previewParam === activePin) return true;

    const headerPin = (req.headers['x-admin-pin'] || '').trim();
    if (headerPin && headerPin === activePin) return true;

    const cookieHeader = req.headers.cookie || '';
    const match = cookieHeader.match(/slb_preview=([^;]+)/);
    if (match && decodeURIComponent(match[1].trim()) === activePin) return true;

    return false;
  }

  // Helper to verify admin authorization header
  function checkAdminAuth(req) {
    const db = loadDB();
    const activePin = (process.env.ADMIN_PIN || db.config?.adminPin || 'betas1986').trim();
    const clientPin = (req.headers['x-admin-pin'] || '').trim();
    return Boolean(clientPin && clientPin === activePin);
  }

  // --- API: Tier & Status ---
  if (pathname === '/api/tier' && req.method === 'GET') {
    const db = loadDB();
    const info = getCurrentTierInfo(db);
    const venmoUser = db.config?.venmoUsername || VENMO_USERNAME;
    // Strip capacity limits and sold/remaining counts from public /api/tier response
    const stripLimit = ({ limit, ...rest }) => rest;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      currentTier: stripLimit(info.currentTier),
      tierIndex: info.tierIndex,
      tierProgressPct: info.tierProgressPct,
      tierPaused: info.tierPaused,
      allSoldOut: Boolean(info.allSoldOut),
      maxActiveTierIndex: info.maxActiveTierIndex,
      tiers: info.tiers.map(stripLimit),
      siteLocked: isSiteLocked(db),
      venmoUsername: venmoUser,
      venmoConfigured: Boolean(venmoUser && venmoUser !== 'YOUR-VENMO-USERNAME'),
      stripeConfigured: getStripeConfig(db).configured,
      stripePublishableKey: getStripeConfig(db).publishableKey,
    }));
  }

  // --- API: Create Product (Blueprint: create-product-chapter) ---
  if ((pathname === '/api/create-product' || pathname === '/create-product') && req.method === 'POST') {
    const db_chk = loadDB();
    if (!getStripeConfig(db_chk).configured) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Stripe is not configured. Set STRIPE_SECRET_KEY.' }));
    }
    try {
      const product = await createOneTimeProduct();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        success: true,
        product,
        default_price: product.default_price,
      }));
    } catch (err) {
      console.error('[STRIPE ERROR] create-product:', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message || 'Failed to create product.' }));
    }
  }

  // --- API: Create Stripe Checkout Session ---
  if ((pathname === '/api/create-checkout-session' || pathname === '/create-checkout-session') && req.method === 'POST') {
    const db_chk = loadDB();
    if (isSiteLocked(db_chk) && !hasPreviewAccess(req, url, db_chk)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Ticket sales are currently paused. Please check back soon!' }));
    }
    if (!getStripeConfig(db_chk).configured) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Stripe is not configured. Set STRIPE_SECRET_KEY.' }));
    }

    const body = await parseBody(req);
    const db = loadDB();

    try {
      // 1. Get current tier info and price
      const tierInfo = getCurrentTierInfo(db);

      // Block purchase if all tiers sold out or the current tier sold out and next drop hasn't been opened yet
      if (tierInfo.allSoldOut) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'All tickets for this event are officially sold out!' }));
      }
      if (tierInfo.tierPaused) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'This tier is sold out! The next ticket drop has not opened yet. Stay tuned for the announcement.' }));
      }

      const currentTier = tierInfo.currentTier;
      const tierPrice = currentTier.price;
      const tierName = currentTier.name;
      const qty = parseOrderQuantity(body.quantity);

      if (tierInfo.remainingInTier !== 'Unlimited' && qty > tierInfo.remainingInTier) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          error: tierInfo.remainingInTier === 1
            ? 'Only 1 ticket remaining in this tier! Switch quantity to 1 to continue.'
            : 'Not enough tickets remaining in this tier.',
        }));
      }

      const buyerName = (body.name || body.buyerName || '').trim();
      const guestName = (body.guestName || '').trim();
      const buyerEmail = (body.email || body.buyerEmail || body.customer_email || '').trim().toLowerCase();
      const buyerPhone = (body.phone || body.buyerPhone || '').trim();

      if (!buyerName) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Please enter your full name.' }));
      }
      if (!buyerEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(buyerEmail)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Please enter a valid email address.' }));
      }

      const orderData = buildOrderTickets({
        qty,
        buyerName,
        guestName,
        buyerEmail,
        buyerPhone,
        tier: currentTier,
        paymentStatus: 'STRIPE_PENDING',
        method: 'CARD',
        emailStatus: 'SENDING',
      });
      const primaryTicket = orderData.tickets[0];

      // 2. Build line item with correct tier name, price, and quantity (max 2)
      const lineItem = await getStripeLineItem(tierName, tierPrice, qty);

      // 3. Create hosted Checkout Session (standard instant card checkout — verifies funds in real time)
      const sessionParams = {
        mode: 'payment',
        managed_payments: { enabled: 'false' },
        allowed_payment_method_types: ['card'],
        line_items: [lineItem],
        customer_email: buyerEmail,
        success_url: `${BASE_URL}/success.html?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${BASE_URL}/#tickets`,
      };

      const session = await stripeRequest('POST', '/v1/checkout/sessions', sessionParams);

      // 4. Persist pending ticket(s) keyed by Stripe session ID (prune expired >24h pending sessions)
      await withDBLock((lockedDb) => {
        if (!lockedDb.pendingSessions) lockedDb.pendingSessions = {};
        const cutoff = Date.now() - 24 * 60 * 60 * 1000;
        for (const [sid, ps] of Object.entries(lockedDb.pendingSessions)) {
          const ts = ps?.purchasedAt ? Date.parse(ps.purchasedAt) : 0;
          if (!ts || ts < cutoff) delete lockedDb.pendingSessions[sid];
        }
        lockedDb.pendingSessions[session.id] = {
          ...primaryTicket,
          quantity: qty,
          orderGroupId: orderData.orderGroupId,
          tickets: orderData.tickets,
          stripeSessionId: session.id,
        };
        saveDB(lockedDb);
      });

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        url: session.url,
        id: session.id,
        ticketId: primaryTicket.ticketId,
        quantity: qty,
      }));
    } catch (err) {
      console.error('[STRIPE ERROR] create-checkout-session:', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message || 'Failed to create payment session.' }));
    }
  }

  // --- API: Webhook Listener (Blueprint: handle-webhooks-chapter) ---
  if ((pathname === '/api/webhook' || pathname === '/webhook') && req.method === 'POST') {
    const body = await parseBody(req);
    const signature = req.headers['stripe-signature'];
    const webhookSecret = getStripeConfig(loadDB()).webhookSecret;
    let event;

    if (webhookSecret && signature) {
      try {
        event = constructStripeEvent(req.rawBody, signature, webhookSecret);
      } catch (err) {
        console.error('[STRIPE WEBHOOK ERROR] Signature verification failed:', err.message);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: `Webhook Error: ${err.message}` }));
      }
    } else {
      event = body;
    }

    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      let session = event.data?.object || {};
      const sessionId = session.id;
      if (!sessionId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Missing session id' }));
      }

      // If no webhook signing secret is configured, verify session directly with Stripe API
      // so forged POST requests cannot issue unpaid tickets.
      if (!webhookSecret) {
        try {
          session = await stripeRequest('GET', `/v1/checkout/sessions/${sessionId}`, {});
        } catch (verifyErr) {
          console.error('[STRIPE WEBHOOK ERROR] Direct session check failed:', verifyErr.message);
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Unable to verify Stripe session' }));
        }
      }

      console.log(`[STRIPE WEBHOOK] ${event.type} for session: ${sessionId} (payment_status=${session.payment_status})`);

      // Strictly verify Stripe confirms actual funds captured (payment_status === 'paid')
      if (session.payment_status !== 'paid') {
        console.log(`[STRIPE WEBHOOK] Skipping session ${sessionId} — payment_status is "${session.payment_status}", not paid.`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ received: true, paid: false }));
      }

      // Best-effort fetch card brand & last4 outside lock
      let cardBrand = '';
      let cardLast4 = '';
      if (session.payment_intent) {
        try {
          const pi = await stripeRequest('GET', `/v1/payment_intents/${session.payment_intent}?expand[]=payment_method`, {});
          cardBrand = pi.payment_method?.card?.brand || '';
          cardLast4 = pi.payment_method?.card?.last4 || '';
        } catch (_) {}
      }

      // --- MUTEX: prevent duplicate ticket creation from simultaneous webhooks ---
      let finalized = { tickets: [], created: false };
      let emailConfig;
      let smsConfig;
      await withDBLock((db) => {
        finalized = finalizeStripeSessionTickets(db, session, cardBrand, cardLast4);
        emailConfig = db.config?.email || {};
        smsConfig = {
          twilioAccountSid: db.config?.twilio?.accountSid || TWILIO_ACCOUNT_SID,
          twilioAuthToken:  db.config?.twilio?.authToken  || TWILIO_AUTH_TOKEN,
          twilioFromNumber: db.config?.twilio?.fromNumber || TWILIO_FROM_NUMBER,
          venmoUsername: db.config?.venmoUsername || VENMO_USERNAME,
        };
      });

      if (finalized.created && finalized.tickets.length > 0) {
        dispatchOrderNotifications(finalized.tickets, emailConfig, smsConfig);
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ received: true }));
  }

  // --- API: Verify Payment (for success.html verification) ---
  if ((pathname === '/api/verify-payment' || pathname === '/verify-payment') && req.method === 'POST') {
    const body = await parseBody(req);
    const sessionId = body.sessionId || body.session_id;

    if (!sessionId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'sessionId required.' }));
    }

    const db = loadDB();
    const existingList = (db.tickets || []).filter(t => t.stripeSessionId === sessionId);
    if (existingList.length > 0 && existingList.every(t => t.paymentStatus === 'PAID')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        success: true,
        ticket: { ...existingList[0], name: existingList[0].buyerName },
        tickets: existingList.map(t => ({ ...t, name: t.buyerName })),
      }));
    }

    try {
      const session = await stripeRequest('GET', `/v1/checkout/sessions/${sessionId}`, {});
      if (session.payment_status === 'paid') {
        let cardBrand = '';
        let cardLast4 = '';
        if (session.payment_intent) {
          try {
            const pi = await stripeRequest('GET', `/v1/payment_intents/${session.payment_intent}?expand[]=payment_method`, {});
            cardBrand = pi.payment_method?.card?.brand || '';
            cardLast4 = pi.payment_method?.card?.last4 || '';
          } catch (_) {}
        }

        let finalized = { tickets: [], created: false };
        let emailConfig;
        let smsConfig;

        await withDBLock((lockedDb) => {
          finalized = finalizeStripeSessionTickets(lockedDb, session, cardBrand, cardLast4);
          emailConfig = lockedDb.config?.email || {};
          smsConfig = {
            twilioAccountSid: lockedDb.config?.twilio?.accountSid || TWILIO_ACCOUNT_SID,
            twilioAuthToken:  lockedDb.config?.twilio?.authToken  || TWILIO_AUTH_TOKEN,
            twilioFromNumber: lockedDb.config?.twilio?.fromNumber || TWILIO_FROM_NUMBER,
            venmoUsername: lockedDb.config?.venmoUsername || VENMO_USERNAME,
          };
        });

        if (finalized.created && finalized.tickets.length > 0) {
          dispatchOrderNotifications(finalized.tickets, emailConfig, smsConfig);
        }

        const primary = finalized.tickets[0];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: true,
          ticket: primary ? { ...primary, name: primary.buyerName } : null,
          tickets: finalized.tickets.map(t => ({ ...t, name: t.buyerName })),
        }));
      } else {
        res.writeHead(402, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Payment has not been completed.' }));
      }
    } catch (err) {
      console.error('[STRIPE ERROR] verify-payment:', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message || 'Error verifying payment.' }));
    }
  }

  // --- API: Finalize ticket after Stripe Checkout completes ---
  if (pathname === '/api/checkout-complete' && req.method === 'POST') {
    const body = await parseBody(req);
    const { session_id } = body;

    if (!session_id) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'session_id required.' }));
    }

    // Quick read-only check first (outside lock, idempotent fast path)
    const dbCheck = loadDB();
    const existingList = (dbCheck.tickets || []).filter(t => t.stripeSessionId === session_id);
    if (existingList.length > 0) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, ticket: existingList[0], tickets: existingList }));
    }
    if (!dbCheck.pendingSessions?.[session_id]) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Session not found.' }));
    }

    try {
      // Verify payment status with Stripe before acquiring lock
      const session = await stripeRequest('GET', `/v1/checkout/sessions/${session_id}`, {});
      if (session.payment_status !== 'paid') {
        res.writeHead(402, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Payment not yet confirmed by Stripe.' }));
      }

      // Extract card details from payment intent (outside lock — network call)
      let cardBrand = '';
      let cardLast4 = '';
      if (session.payment_intent) {
        try {
          const pi = await stripeRequest('GET', `/v1/payment_intents/${session.payment_intent}?expand[]=payment_method`, {});
          cardBrand = pi.payment_method?.card?.brand || '';
          cardLast4 = pi.payment_method?.card?.last4 || '';
        } catch (_) { /* non-fatal */ }
      }

      let finalized = { tickets: [], created: false };
      let emailConfig;
      let smsConfig;
      await withDBLock((db) => {
        finalized = finalizeStripeSessionTickets(db, session, cardBrand, cardLast4);
        emailConfig = db.config?.email || {};
        smsConfig = {
          twilioAccountSid: db.config?.twilio?.accountSid || TWILIO_ACCOUNT_SID,
          twilioAuthToken:  db.config?.twilio?.authToken  || TWILIO_AUTH_TOKEN,
          twilioFromNumber: db.config?.twilio?.fromNumber || TWILIO_FROM_NUMBER,
          venmoUsername: db.config?.venmoUsername || VENMO_USERNAME,
        };
      });

      if (!finalized.tickets.length) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Session not found or already processed.' }));
      }

      if (finalized.created) {
        dispatchOrderNotifications(finalized.tickets, emailConfig, smsConfig);
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, ticket: finalized.tickets[0], tickets: finalized.tickets }));
    } catch (err) {
      console.error('[STRIPE ERROR] checkout-complete:', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message || 'Could not finalize ticket.' }));
    }
  }

  // --- API: Legacy Direct Purchase (disabled — Stripe Checkout Apple Pay / Card only) ---
  if (pathname === '/api/purchase' && req.method === 'POST') {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      error: 'Venmo checkout has been removed. All ticket purchases must go through secure Stripe Checkout (Apple Pay / Debit / Credit Card).',
    }));
  }
  if (false && pathname === '/api/purchase' && req.method === 'POST') {
    const db_chk = loadDB();
    if (isSiteLocked(db_chk) && !hasPreviewAccess(req, url, db_chk)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Ticket sales are currently paused. Please check back soon!' }));
    }
    const body = await parseBody(req);
    const { name, email, phone, paymentMethod, cardNumber, cardExp, cardCvc, zip } = body;

    if (!name || !name.trim()) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Please enter your full name.' }));
    }
    if (!email || !email.includes('@')) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Please enter a valid email address.' }));
    }

    // Determine payment method — card payments MUST go through Stripe Checkout so real bank funds are verified
    const method = paymentMethod || 'card';
    if (method !== 'venmo') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        error: 'Debit/Credit card purchases must go through secure Stripe Checkout so funds are verified in real time.',
      }));
    }

    const cardBrand = '';
    const cardLast4 = '';

    // --- MUTEX: serialize ticket writes to prevent race conditions ---
    let purchaseResult;
    try {
      purchaseResult = await withDBLock((db) => {
        const info = getCurrentTierInfo(db);

        // Block if tier sold out and next drop not yet opened
        if (info.tierPaused) {
          throw Object.assign(new Error('This tier is sold out! The next ticket drop has not opened yet. Stay tuned for the announcement.'), { statusCode: 409 });
        }

        const tier = info.currentTier;
        const qty = parseOrderQuantity(body.quantity);
        if (info.remainingInTier !== 'Unlimited' && qty > info.remainingInTier) {
          throw Object.assign(new Error(
            info.remainingInTier === 1
              ? 'Only 1 ticket remaining in this tier! Switch quantity to 1 to continue.'
              : 'Not enough tickets remaining in this tier.'
          ), { statusCode: 409 });
        }

        const cleanName = name.trim();
        const guestName = (body.guestName || '').trim();
        const cleanEmail = email.trim().toLowerCase();
        const cleanPhone = (phone || '').trim();

        // Deduplicate accidental double-clicks: if same buyer (email + primary name + qty) created
        // VENMO_PENDING reservations for this exact tier within the last 15 minutes, reuse them.
        const dedupeCutoff = Date.now() - 15 * 60 * 1000;
        const matchingLead = (db.tickets || []).find(t =>
          t.paymentStatus === 'VENMO_PENDING' &&
          t.tier === tier.name &&
          (t.orderSize || 1) === qty &&
          (t.orderIndex || 1) === 1 &&
          (t.buyerEmail || '').toLowerCase() === cleanEmail &&
          (t.buyerName || '').trim().toLowerCase() === cleanName.toLowerCase() &&
          Date.parse(t.purchasedAt || 0) >= dedupeCutoff
        );
        if (matchingLead) {
          const existingOrder = matchingLead.orderGroupId
            ? db.tickets.filter(t => t.orderGroupId === matchingLead.orderGroupId && t.paymentStatus === 'VENMO_PENDING')
            : [matchingLead];
          if (cleanPhone) {
            for (const et of existingOrder) {
              if (!et.buyerPhone) et.buyerPhone = cleanPhone;
            }
            saveDB(db);
          }
          console.log(`[DEDUPE] Reusing ${existingOrder.length}x pending Venmo order ${matchingLead.ticketId} for ${cleanEmail}`);
          return {
            tickets: existingOrder,
            tierPrice: matchingLead.price,
            emailConfig: db.config?.email || {},
            venmoUser: db.config?.venmoUsername || VENMO_USERNAME,
          };
        }

        const orderData = buildOrderTickets({
          qty,
          buyerName: cleanName,
          guestName,
          buyerEmail: cleanEmail,
          buyerPhone: cleanPhone,
          tier,
          paymentStatus: 'VENMO_PENDING',
          method: 'VENMO',
          emailStatus: 'PENDING_PAYMENT',
        });

        db.tickets.push(...orderData.tickets);
        saveDB(db);
        console.log(`[MUTEX] ${orderData.tickets.length}x Venmo ticket(s) written (${orderData.tickets[0].ticketId}, total: ${db.tickets.length})`);

        return {
          tickets: orderData.tickets,
          tierPrice: tier.price,
          emailConfig: db.config?.email || {},
          venmoUser: db.config?.venmoUsername || VENMO_USERNAME,
          smsConfig: {
            twilioAccountSid: db.config?.twilio?.accountSid || TWILIO_ACCOUNT_SID,
            twilioAuthToken:  db.config?.twilio?.authToken  || TWILIO_AUTH_TOKEN,
            twilioFromNumber: db.config?.twilio?.fromNumber || TWILIO_FROM_NUMBER,
            venmoUsername: db.config?.venmoUsername || VENMO_USERNAME,
          },
        };
      });
    } catch (lockErr) {
      console.error('[MUTEX ERROR] purchase lock failed:', lockErr.message);
      const statusCode = lockErr.statusCode || 500;
      res.writeHead(statusCode, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: lockErr.message || 'Server error processing purchase. Please try again.' }));
    }

    const { tickets: orderTickets, tierPrice, venmoUser } = purchaseResult;
    const primary = orderTickets[0];
    const qty = orderTickets.length;
    const totalPrice = tierPrice * qty;

    // Venmo tickets stay VENMO_PENDING with locked QR and NO email/SMS sent yet.
    // The real ticket email & SMS are sent ONLY after payment is confirmed by admin.
    console.log(`[PURCHASE] ${qty}x Venmo pending reservation created for ${primary.ticketId} (${primary.buyerEmail}) — awaiting payment confirmation.`);

    const venmoNote = qty > 1
      ? `Banda Night - ${qty}x - ${primary.ticketId} - ${primary.buyerName}`
      : `Banda Night - ${primary.ticketId} - ${primary.buyerName}`;
    const venmoDeepLink = `https://venmo.com/${venmoUser}?txn=pay&amount=${totalPrice}&note=${encodeURIComponent(venmoNote)}`;

    const serializeTicket = (t) => ({
      ticketId: t.ticketId,
      buyerName: t.buyerName,
      buyerEmail: t.buyerEmail,
      tier: t.tier,
      price: t.price,
      orderGroupId: t.orderGroupId || null,
      orderSize: t.orderSize || 1,
      orderIndex: t.orderIndex || 1,
      orderTotal: t.orderTotal || t.price,
      cardBrand: t.cardBrand,
      cardLast4: t.cardLast4,
      paymentStatus: t.paymentStatus,
      method: t.method,
      purchasedAt: t.purchasedAt,
      // Only expose securityToken after payment is confirmed (never for unpaid pending orders)
      securityToken: t.paymentStatus === 'PAID' ? t.securityToken : null,
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      success: true,
      quantity: qty,
      totalPrice,
      venmoDeepLink: method === 'venmo' ? venmoDeepLink : null,
      venmoUsername: venmoUser,
      ticket: serializeTicket(primary),
      tickets: orderTickets.map(serializeTicket),
    }));
  }

  // --- API: Door Check-in Verification ---
  if (pathname === '/api/checkin' && req.method === 'POST') {
    if (!checkAdminAuth(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized. Chapter passcode required.' }));
    }

    const body = await parseBody(req);
    let { ticketId, confirmVenmo } = body;

    if (!ticketId || typeof ticketId !== 'string') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Ticket ID is required.' }));
    }

    const rawInput = ticketId.trim();
    let scannedToken = (typeof body.token === 'string' ? body.token.trim() : '');
    // Allow parsing if full JSON was scanned from QR (parse BEFORE uppercasing keys)
    if (rawInput.startsWith('{')) {
      try {
        const parsed = JSON.parse(rawInput);
        if (parsed.ticketId) ticketId = String(parsed.ticketId).trim().toUpperCase();
        if (parsed.token && !scannedToken) scannedToken = String(parsed.token).trim();
      } catch (e) {
        ticketId = rawInput.toUpperCase();
      }
    } else {
      ticketId = rawInput.toUpperCase();
    }

    let checkinResponse;
    let venmoConfirmEmailArgs = null;

    await withDBLock((db) => {
      const ticket = db.tickets.find(t => t.ticketId.toUpperCase() === ticketId);

      if (!ticket) {
        checkinResponse = {
          valid: false,
          message: 'Invalid Ticket — Code not found in database.',
        };
        return;
      }

      if (scannedToken && ticket.securityToken && scannedToken.toLowerCase() !== ticket.securityToken.toLowerCase()) {
        checkinResponse = {
          valid: false,
          message: '⛔ Invalid QR security signature — possible counterfeit pass.',
        };
        return;
      }

      if (ticket.paymentStatus === 'REFUNDED') {
        checkinResponse = {
          valid: false,
          isRefunded: true,
          message: '⛔ TICKET VOID / REFUNDED — Do NOT allow entry!',
          ticket,
        };
        return;
      }

      // Door check: Is ticket paid?
      if (ticket.paymentStatus !== 'PAID') {
        if (confirmVenmo && ticket.paymentStatus === 'VENMO_PENDING') {
          // Door staff verified and confirmed payment on the spot
          ticket.paymentStatus = 'PAID';
          ticket.paidAt = new Date().toISOString();
          const emailConfig = db.config?.email || {};
          venmoConfirmEmailArgs = {
            ticket: { ...ticket },
            config: { ...emailConfig, venmoUsername: db.config?.venmoUsername || VENMO_USERNAME },
          };
        } else {
          checkinResponse = {
            valid: false,
            isPending: true,
            message: '⚠️ UNPAID TICKET — Venmo payment is still pending! Verify transfer before admitting.',
            ticket,
          };
          return;
        }
      }

      if (ticket.checkedIn) {
        checkinResponse = {
          valid: false,
          alreadyCheckedIn: true,
          message: `⚠️ ALREADY SCANNED! Checked in on ${new Date(ticket.checkedInAt).toLocaleTimeString()}`,
          ticket,
        };
        return;
      }

      // Mark as checked in
      ticket.checkedIn = true;
      ticket.checkedInAt = new Date().toISOString();
      saveDB(db);

      checkinResponse = {
        valid: true,
        message: '✅ ADMISSION GRANTED! Welcome to Banda Night.',
        ticket,
      };
    });

    if (venmoConfirmEmailArgs) {
      sendTicketReceipt(venmoConfirmEmailArgs.ticket, venmoConfirmEmailArgs.config, BASE_URL)
        .catch(e => console.error('Venmo checkin email error:', e.message));
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(checkinResponse));
  }

  // --- API: Admin Passcode Login / Verification ---
  if (pathname === '/api/admin/verify-pin' && req.method === 'POST') {
    const body = await parseBody(req);
    const db = loadDB();
    const activePin = (process.env.ADMIN_PIN || db.config?.adminPin || 'betas1986').trim();
    const submittedPin = (body.pin || '').trim();

    if (submittedPin && submittedPin === activePin) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, message: 'Authenticated' }));
    } else {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'Incorrect chapter passcode' }));
    }
  }

  // Intercept any other /api/admin/* endpoint and require valid PIN
  if (pathname.startsWith('/api/admin/')) {
    if (!checkAdminAuth(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized. Valid chapter passcode required.' }));
    }
  }

  // --- API: Admin Data ---
  if (pathname === '/api/admin/tickets' && req.method === 'GET') {
    const db = loadDB();
    const info = getCurrentTierInfo(db);
    const activeTickets = db.tickets.filter(t => t.paymentStatus !== 'REFUNDED');
    const paidTickets = activeTickets.filter(t => t.paymentStatus === 'PAID');
    const totalRevenue = paidTickets.reduce((acc, t) => acc + (t.price || 0), 0);
    const checkedInCount = activeTickets.filter(t => t.checkedIn).length;
    const venmoPending = activeTickets.filter(t => t.paymentStatus === 'VENMO_PENDING').length;
    const refundedCount = db.tickets.filter(t => t.paymentStatus === 'REFUNDED').length;
    const venmoUser = db.config?.venmoUsername || VENMO_USERNAME;

    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      tickets: [...db.tickets].reverse(),
      totalSold: paidTickets.length,
      totalRevenue,
      checkedInCount,
      venmoPending,
      refundedCount,
      venmoUsername: venmoUser,
      currentTier: info.currentTier,
      paidInTier: info.paidInTier,
      remainingInTier: info.remainingInTier,
      tiers: info.tiers,
      tierPaused: info.tierPaused,
      allSoldOut: Boolean(info.allSoldOut),
      maxActiveTierIndex: info.maxActiveTierIndex,
    }));
  }

  // --- API: Admin Venmo, Email & SMS Config ---
  if (pathname === '/api/admin/config' && req.method === 'GET') {
    const db = loadDB();
    const venmoUser = db.config?.venmoUsername || VENMO_USERNAME;
    const emailConfig = db.config?.email || {};
    const twilioConfig = db.config?.twilio || {};
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      siteLocked: isSiteLocked(db),
      venmoUsername: venmoUser,
      adminPinConfigured: Boolean(db.config?.adminPin || process.env.ADMIN_PIN),
      email: (() => {
        const storedKey = (emailConfig.resendApiKey || emailConfig.brevoApiKey || emailConfig.sendgridApiKey || '').trim();
        const envKey = (process.env.BREVO_API_KEY || process.env.SENDGRID_API_KEY || process.env.RESEND_API_KEY || '').trim();
        const activeKey = storedKey || envKey;
        const detectKeyType = (k) => {
          if (!k) return '';
          if (k.startsWith('xkeysib-')) return 'brevo';
          if (k.startsWith('SG.')) return 'sendgrid';
          if (k.startsWith('re_')) return 'resend';
          return 'other';
        };
        const apiKeyType = detectKeyType(activeKey);
        return {
          provider: emailConfig.provider || (activeKey ? 'resend' : (emailConfig.smtpHost ? 'smtp' : 'simulated')),
          resendApiKey: storedKey ? '••••••••' + storedKey.slice(-4) : (envKey ? '••••(env)' : ''),
          apiKeyType,
          smtpHost: emailConfig.smtpHost || '',
          smtpPort: emailConfig.smtpPort || 465,
          smtpUser: emailConfig.smtpUser || '',
          hasSmtpPass: Boolean(emailConfig.smtpPass),
          fromEmail: emailConfig.fromEmail || '',
        };
      })(),
      twilio: {
        accountSid: twilioConfig.accountSid ? '••••••••' + twilioConfig.accountSid.slice(-4) : (TWILIO_ACCOUNT_SID ? '••••(env)' : ''),
        hasAuthToken: Boolean(twilioConfig.authToken || TWILIO_AUTH_TOKEN),
        fromNumber: twilioConfig.fromNumber || TWILIO_FROM_NUMBER || '',
        configured: Boolean((twilioConfig.accountSid || TWILIO_ACCOUNT_SID) && (twilioConfig.authToken || TWILIO_AUTH_TOKEN) && (twilioConfig.fromNumber || TWILIO_FROM_NUMBER)),
      },
      stripe: {
        publishableKey: getStripeConfig(db).publishableKey,
        hasSecretKey: Boolean(getStripeConfig(db).secretKey),
        configured: getStripeConfig(db).configured,
      },
      storage: {
        backend: pgPool ? 'postgres' : 'file',
        pgInstalled: Boolean(pgModule),
        hasDatabaseUrl: Boolean((process.env.DATABASE_URL || '').trim()),
        error: _pgError || null,
      },
    }));
  }

  if (pathname === '/api/admin/config' && req.method === 'POST') {
    const body = await parseBody(req);
    const db = loadDB();
    if (!db.config) db.config = {};
    if (typeof body.siteLocked === 'boolean') {
      db.config.siteLocked = body.siteLocked;
    }
    if (typeof body.minTierIndex === 'number') {
      db.config.minTierIndex = Math.max(0, Math.min(TIERS.length - 1, body.minTierIndex));
    }
    if (typeof body.maxActiveTierIndex === 'number') {
      db.config.maxActiveTierIndex = Math.max(0, Math.min(TIERS.length - 1, body.maxActiveTierIndex));
    }
    if (typeof body.venmoUsername === 'string') {
      const clean = body.venmoUsername.trim().replace(/^@/, '');
      db.config.venmoUsername = clean;
      VENMO_USERNAME = clean;
    }
    if (typeof body.adminPin === 'string' && body.adminPin.trim().length >= 4) {
      db.config.adminPin = body.adminPin.trim();
    }
    if (body.email && typeof body.email === 'object') {
      if (!db.config.email) db.config.email = {};
      if (body.email.provider) db.config.email.provider = body.email.provider;
      if (body.email.resendApiKey && !body.email.resendApiKey.includes('••••')) {
        db.config.email.resendApiKey = body.email.resendApiKey.trim();
      }
      if (body.email.smtpHost !== undefined) db.config.email.smtpHost = body.email.smtpHost.trim();
      if (body.email.smtpPort !== undefined) db.config.email.smtpPort = parseInt(body.email.smtpPort, 10) || 465;
      if (body.email.smtpUser !== undefined) db.config.email.smtpUser = body.email.smtpUser.trim();
      if (body.email.smtpPass && !body.email.smtpPass.includes('••••')) {
        db.config.email.smtpPass = body.email.smtpPass.trim();
      }
      if (body.email.fromEmail !== undefined) db.config.email.fromEmail = body.email.fromEmail.trim();
    }
    // Save Twilio credentials from dashboard
    if (body.twilio && typeof body.twilio === 'object') {
      if (!db.config.twilio) db.config.twilio = {};
      if (body.twilio.accountSid && !body.twilio.accountSid.includes('••••')) {
        db.config.twilio.accountSid = body.twilio.accountSid.trim();
      }
      if (body.twilio.authToken && !body.twilio.authToken.includes('••••')) {
        db.config.twilio.authToken = body.twilio.authToken.trim();
      }
      if (body.twilio.fromNumber !== undefined) {
        db.config.twilio.fromNumber = body.twilio.fromNumber.trim();
      }
    }
    // Save Stripe credentials from dashboard
    if (body.stripe && typeof body.stripe === 'object') {
      if (!db.config.stripe) db.config.stripe = {};
      if (body.stripe.publishableKey !== undefined && !body.stripe.publishableKey.includes('••••')) {
        db.config.stripe.publishableKey = body.stripe.publishableKey.trim();
      }
      if (body.stripe.secretKey && !body.stripe.secretKey.includes('••••')) {
        db.config.stripe.secretKey = body.stripe.secretKey.trim();
      }
      if (body.stripe.webhookSecret && !body.stripe.webhookSecret.includes('••••')) {
        db.config.stripe.webhookSecret = body.stripe.webhookSecret.trim();
      }
    }
    saveDB(db);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      success: true,
      config: db.config,
    }));
  }

  // --- API: Toggle Public Website Lock ---
  if (pathname === '/api/admin/toggle-lock' && req.method === 'POST') {
    if (!checkAdminAuth(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized.' }));
    }
    const body = await parseBody(req);
    const nextState = await withDBLock((db) => {
      if (!db.config) db.config = {};
      const current = isSiteLocked(db);
      const next = typeof body.locked === 'boolean' ? body.locked : !current;
      db.config.siteLocked = next;
      saveDB(db);
      return next;
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, siteLocked: nextState }));
  }

  // --- API: Admin Open Next Tier Drop ---
  if (pathname === '/api/admin/open-next-tier' && req.method === 'POST') {
    if (!checkAdminAuth(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized.' }));
    }
    let result;
    try {
      result = await withDBLock((db) => {
        if (!db.config) db.config = {};
        const currentMax = typeof db.config.maxActiveTierIndex === 'number' ? db.config.maxActiveTierIndex : 0;
        if (currentMax >= TIERS.length - 1) {
          throw Object.assign(new Error('All tiers are already open. No more tiers to unlock.'), { statusCode: 400 });
        }
        const newMax = currentMax + 1;
        db.config.maxActiveTierIndex = newMax;
        saveDB(db);
        console.log(`[TIER DROP] Tier unlocked to index ${newMax}: ${TIERS[newMax].name} ($${TIERS[newMax].price})`);
        return {
          success: true,
          unlockedTier: TIERS[newMax],
          maxActiveTierIndex: newMax,
          message: `${TIERS[newMax].name} ($${TIERS[newMax].price}) is now open for purchase!`,
        };
      });
    } catch (err) {
      res.writeHead(err.statusCode || 500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(result));
  }

  // --- API: Admin Test Stripe Checkout Session Creation & Account Readiness ---
  if (pathname === '/api/admin/test-stripe' && req.method === 'POST') {
    const db_chk = loadDB();
    const stripeCfg = getStripeConfig(db_chk);
    if (!stripeCfg.configured) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'Stripe secret key is not configured.' }));
    }
    try {
      const account = await stripeRequest('GET', '/v1/account', {});
      const tierInfo = getCurrentTierInfo(db_chk);
      const diagTier = tierInfo.currentTier;
      const lineItem = await getStripeLineItem(`Diagnostic Test (${diagTier.name})`, diagTier.price || 25, 1);
      const session = await stripeRequest('POST', '/v1/checkout/sessions', {
        mode: 'payment',
        managed_payments: { enabled: 'false' },
        allowed_payment_method_types: ['card'],
        line_items: [lineItem],
        customer_email: 'stripe-diagnostic@example.com',
        success_url: `${BASE_URL}/success.html?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${BASE_URL}/#tickets`,
      });

      let checkoutPageStatus = null;
      if (session?.url) {
        checkoutPageStatus = await new Promise((resolve) => {
          const checkReq = https.get(session.url, { timeout: 10000 }, (r) => {
            r.resume();
            resolve(r.statusCode || null);
          });
          checkReq.on('error', () => resolve(null));
          checkReq.on('timeout', () => { checkReq.destroy(); resolve(null); });
        });
      }

      // Immediately expire the diagnostic session so it can never be paid
      let expired = false;
      if (session?.id) {
        try {
          const expRes = await stripeRequest('POST', `/v1/checkout/sessions/${session.id}/expire`, {});
          expired = expRes?.status === 'expired';
        } catch (_) {}
      }

      const chargesEnabled = Boolean(account?.charges_enabled);
      const payoutsEnabled = Boolean(account?.payouts_enabled);
      const detailsSubmitted = Boolean(account?.details_submitted);
      const disabledReason = account?.requirements?.disabled_reason || null;
      const currentlyDue = account?.requirements?.currently_due || [];
      const pastDue = account?.requirements?.past_due || [];

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        success: chargesEnabled && Boolean(session?.url),
        sessionId: session.id,
        hasUrl: Boolean(session.url),
        livemode: Boolean(session.livemode),
        sessionStatus: session.status,
        paymentStatus: session.payment_status,
        amountTotal: session.amount_total,
        currency: session.currency,
        paymentMethodTypes: session.payment_method_types || [],
        checkoutPageStatus,
        expired,
        tierPaused: Boolean(tierInfo.tierPaused),
        currentTier: { name: diagTier.name, price: diagTier.price },
        webhookSecretConfigured: Boolean(stripeCfg.webhookSecret),
        account: {
          displayName: account?.settings?.dashboard?.display_name || account?.business_profile?.name || '',
          country: account?.country || '',
          defaultCurrency: account?.default_currency || '',
          chargesEnabled,
          payoutsEnabled,
          detailsSubmitted,
          disabledReason,
          currentlyDue,
          pastDue,
        },
        message: chargesEnabled
          ? 'Stripe account is active, accepting card payments, and hosted checkout verified!'
          : 'Stripe session created, but account charges_enabled is false.',
      }));
    } catch (err) {
      console.error('[STRIPE DIAGNOSTIC ERROR]', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: err.message }));
    }
  }

  // --- API: Admin Restore Tickets Backup ---
  if (pathname === '/api/admin/restore-tickets' && req.method === 'POST') {
    const body = await parseBody(req);
    if (!Array.isArray(body.tickets)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'tickets array required.' }));
    }
    const restoredCount = await withDBLock((db) => {
      if (!db.config) db.config = {};
      if (body.overwrite === true) {
        db.tickets = [...body.tickets].reverse().filter(t => t && t.ticketId);
      } else {
        // Preserve chronological order (oldest first) while keeping unique ticketIds
        const existingIds = new Set((db.tickets || []).map(t => t.ticketId));
        const toAdd = [...body.tickets].reverse().filter(t => t && t.ticketId && !existingIds.has(t.ticketId));
        db.tickets = [...(db.tickets || []), ...toAdd];
      }
      if (typeof body.maxActiveTierIndex === 'number') {
        db.config.maxActiveTierIndex = body.maxActiveTierIndex;
      }
      if (typeof body.siteLocked === 'boolean') {
        db.config.siteLocked = body.siteLocked;
      }
      saveDB(db);
      return db.tickets.length;
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, totalTickets: restoredCount }));
  }

  // --- API: Admin Send Test Email ---
  if (pathname === '/api/admin/test-email' && req.method === 'POST') {
    const body = await parseBody(req);
    const { toEmail } = body;
    if (!toEmail || !toEmail.includes('@')) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Valid email address required.' }));
    }

    const db = loadDB();
    const emailConfig = db.config?.email || {};

    try {
      const result = await sendTestEmail(toEmail.trim(), {
        ...emailConfig,
        venmoUsername: db.config?.venmoUsername || VENMO_USERNAME,
      }, BASE_URL);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        success: true,
        message: result.simulated
          ? `Test receipt logged to console (Simulation mode). Set Resend key or Gmail credentials to deliver to live inboxes.`
          : `Live test receipt sent to ${toEmail} via ${result.provider}!`,
        result,
      }));
    } catch (err) {
      console.error('[TEST EMAIL ERROR]', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message || 'Failed to send test email.' }));
    }
  }

  // --- API: Admin Send Test SMS ---
  if (pathname === '/api/admin/test-sms' && req.method === 'POST') {
    const body = await parseBody(req);
    const { toPhone } = body;
    if (!toPhone) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Phone number required.' }));
    }

    const db = loadDB();
    const twilioConfig = {
      twilioAccountSid: db.config?.twilio?.accountSid || TWILIO_ACCOUNT_SID,
      twilioAuthToken:  db.config?.twilio?.authToken  || TWILIO_AUTH_TOKEN,
      twilioFromNumber: db.config?.twilio?.fromNumber || TWILIO_FROM_NUMBER,
    };

    try {
      const result = await sendTestSms(toPhone.trim(), twilioConfig);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        success: true,
        message: `Test SMS sent to ${toPhone} via Twilio!`,
        result,
      }));
    } catch (err) {
      console.error('[TEST SMS ERROR]', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message || 'Failed to send test SMS.' }));
    }
  }

  // --- API: Resend / Forward Receipt Email ---
  if (pathname === '/api/send-receipt' && req.method === 'POST') {
    if (!checkAdminAuth(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized. Valid chapter passcode required.' }));
    }

    const body = await parseBody(req);
    const { ticketId, recipientEmail } = body;

    if (!ticketId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Ticket ID required.' }));
    }

    const db = loadDB();
    const ticket = db.tickets.find(t => t.ticketId === ticketId);

    if (!ticket) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Ticket not found.' }));
    }

    if (ticket.paymentStatus !== 'PAID') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Ticket has not been paid yet! Confirm payment before sending a ticket pass.' }));
    }

    const dispatchTicket = {
      ...ticket,
      buyerEmail: (recipientEmail && recipientEmail.includes('@')) ? recipientEmail.trim().toLowerCase() : ticket.buyerEmail,
    };

    try {
      const emailConfig = db.config?.email || {};
      const result = await sendTicketReceipt(dispatchTicket, {
        ...emailConfig,
        venmoUsername: db.config?.venmoUsername || VENMO_USERNAME,
      }, BASE_URL);

      ticket.emailStatus = result.simulated ? 'SIMULATED' : 'SENT';
      ticket.emailSentAt = new Date().toISOString();
      ticket.emailProvider = result.provider || 'simulated';
      ticket.emailError = null;
      saveDB(db);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        success: true,
        message: `Receipt dispatched to ${dispatchTicket.buyerEmail}`,
        provider: result.provider || 'simulated',
      }));
    } catch (err) {
      console.error('[RESEND RECEIPT ERROR]', err);
      ticket.emailStatus = 'FAILED';
      ticket.emailError = err.message;
      saveDB(db);

      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message || 'Could not send receipt email.' }));
    }
  }

  // --- API: Public Ticket View for Mobile Pass ---
  if (pathname === '/api/ticket' && req.method === 'GET') {
    const ticketId = url.searchParams.get('id');
    if (!ticketId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Ticket ID required' }));
    }

    const db = loadDB();
    const ticket = db.tickets.find(t => t.ticketId === ticketId);

    if (!ticket) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Ticket not found.' }));
    }

    const siblingTickets = ticket.orderGroupId
      ? db.tickets
          .filter(t => t.orderGroupId === ticket.orderGroupId && t.ticketId !== ticket.ticketId)
          .map(t => ({
            ticketId: t.ticketId,
            buyerName: t.buyerName,
            orderIndex: t.orderIndex || 2,
            paymentStatus: t.paymentStatus,
          }))
      : [];

    // Return safe attendee ticket pass data (never expose securityToken until PAID)
    const isTicketPaid = ticket.paymentStatus === 'PAID';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      success: true,
      ticket: {
        ticketId: ticket.ticketId,
        securityToken: isTicketPaid ? ticket.securityToken : null,
        buyerName: ticket.buyerName,
        buyerEmail: ticket.buyerEmail,
        tier: ticket.tier,
        price: ticket.price,
        orderGroupId: ticket.orderGroupId || null,
        orderSize: ticket.orderSize || 1,
        orderIndex: ticket.orderIndex || 1,
        orderTotal: ticket.orderTotal || ticket.price,
        method: ticket.method,
        paymentStatus: ticket.paymentStatus,
        cardBrand: ticket.cardBrand || 'Card',
        cardLast4: ticket.cardLast4 || '4242',
        purchasedAt: ticket.purchasedAt,
        checkedIn: Boolean(ticket.checkedIn),
        venmoUsername: db.config?.venmoUsername || VENMO_USERNAME,
      },
      siblingTickets,
    }));
  }

  // --- API: Admin confirm Venmo payment ---
  if (pathname === '/api/admin/confirm-venmo' && req.method === 'POST') {
    const body = await parseBody(req);
    const { ticketId, confirmOrder } = body;

    if (!ticketId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Ticket ID required.' }));
    }

    let confirmResult = null;
    await withDBLock((db) => {
      const ticket = db.tickets.find(t => t.ticketId === ticketId);
      if (!ticket) return;

      const targets = (confirmOrder && ticket.orderGroupId)
        ? db.tickets.filter(t => t.orderGroupId === ticket.orderGroupId && t.paymentStatus === 'VENMO_PENDING')
        : [ticket];

      const paidNow = new Date().toISOString();
      for (const t of targets) {
        t.paymentStatus = 'PAID';
        t.paidAt = t.paidAt || paidNow;
      }
      saveDB(db);

      confirmResult = {
        ticket: { ...ticket },
        tickets: targets.map(t => ({ ...t })),
        emailConfig: db.config?.email || {},
        smsConfigVenmo: {
          twilioAccountSid: db.config?.twilio?.accountSid || TWILIO_ACCOUNT_SID,
          twilioAuthToken:  db.config?.twilio?.authToken  || TWILIO_AUTH_TOKEN,
          twilioFromNumber: db.config?.twilio?.fromNumber || TWILIO_FROM_NUMBER,
          venmoUsername: db.config?.venmoUsername || VENMO_USERNAME,
        },
      };
    });

    if (!confirmResult) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Ticket not found.' }));
    }

    const { ticket, tickets: confirmedTickets, emailConfig, smsConfigVenmo } = confirmResult;

    // Automatically send receipt with activated QR code(s) to attendee now that ticket(s) are paid!
    dispatchOrderNotifications(confirmedTickets, emailConfig, smsConfigVenmo);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, ticketId, ticket, confirmedCount: confirmedTickets.length }));
  }

  // --- API: Admin refund / cancel ticket ---
  if (pathname === '/api/admin/refund' && req.method === 'POST') {
    const body = await parseBody(req);
    const { ticketId } = body;

    if (!ticketId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Ticket ID required.' }));
    }

    const found = await withDBLock((db) => {
      const ticket = db.tickets.find(t => t.ticketId === ticketId);
      if (!ticket) return false;
      ticket.paymentStatus = 'REFUNDED';
      ticket.refundedAt = new Date().toISOString();
      saveDB(db);
      return true;
    });

    if (!found) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Ticket not found.' }));
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, ticketId }));
  }

  // --- Serve Static Assets ---
  let filePath = pathname === '/' ? '/index.html' : pathname;

  // Intercept root page when public website is locked
  const db_static = loadDB();
  if (isSiteLocked(db_static) && (filePath === '/index.html' || pathname === '/') && !hasPreviewAccess(req, url, db_static)) {
    filePath = '/locked.html';
  }

  filePath = path.join(PUBLIC_DIR, filePath);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Access Denied');
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not Found');
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache, no-store, must-revalidate, max-age=0',
      'Pragma': 'no-cache',
      'Expires': '0',
    });
    fs.createReadStream(filePath).pipe(res);
  });
});

initDB()
  .catch(err => console.error('[DB] Startup init error:', err.message))
  .finally(() => {
    server.listen(PORT, () => {
      console.log(`\n🎺 BANDA NIGHT 2027 TICKET PLATFORM`);
      console.log(`===============================================`);
      console.log(`💾 Storage Backend:   ${pgPool ? 'PostgreSQL (Permanent)' : 'Local JSON File'}`);
      console.log(`✨ Main Event Page:   http://localhost:${PORT}`);
      console.log(`📊 Admin Dashboard:   http://localhost:${PORT}/admin.html`);
      console.log(`🔍 Door Scanner:      http://localhost:${PORT}/scanner.html`);
      console.log(`💳 Card Payments:     Integrated & Ready (Instant Ticket + QR)`);
      console.log(`===============================================\n`);
    });
  });
