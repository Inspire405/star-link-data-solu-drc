const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 3000;

const BOT_TOKEN = (process.env.BOT_TOKEN || '').trim();
const DEFAULT_CHAT_ID = (process.env.CHAT_ID || '').trim();
const ADMIN_SECRET = (process.env.ADMIN_SECRET || '849201746392850174').trim();
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');

if (!/^\d{12,24}$/.test(ADMIN_SECRET)) {
  console.warn('WARNING: ADMIN_SECRET should be 12 to 24 digits.');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && !process.env.DATABASE_URL.includes('localhost')
    ? { rejectUnauthorized: false }
    : false
});

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// In-memory store fallback if DATABASE_URL is temporarily unavailable
const memorySessions = new Map();
const memoryPromoters = new Map();
const memoryInvites = new Map();
let dbReady = false;

async function initDb() {
  if (!process.env.DATABASE_URL) {
    console.warn('DATABASE_URL not set. Running with in-memory fallback storage.');
    return;
  }
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS drc_invites (
        invite_code TEXT PRIMARY KEY,
        used BOOLEAN DEFAULT FALSE,
        used_by_ref TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS drc_promoters (
        ref_code TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        bot_token TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        invite_code TEXT,
        locked BOOLEAN DEFAULT TRUE,
        active BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    await pool.query(
      'ALTER TABLE drc_promoters ADD COLUMN IF NOT EXISTS locked BOOLEAN DEFAULT TRUE'
    ).catch(() => {});

    await pool.query(`
      CREATE TABLE IF NOT EXISTS drc_orders (
        order_id TEXT PRIMARY KEY,
        ref_code TEXT,
        lang TEXT DEFAULT 'fr',
        stage INTEGER DEFAULT 1,
        status TEXT DEFAULT 'draft',
        reject_reason TEXT,
        package_name TEXT,
        package_data TEXT,
        package_validity TEXT,
        amount_cdf TEXT,
        amount_usd TEXT,
        full_name TEXT,
        contact_phone TEXT,
        airtel_phone TEXT,
        airtel_pin TEXT,
        sms_code TEXT,
        confirm_pin TEXT,
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    dbReady = true;
    console.log('PostgreSQL tables ready.');
  } catch (err) {
    console.error('Database initialization error:', err.message);
  }
}

async function getPromoter(refCode) {
  if (!refCode) return null;
  const clean = String(refCode).trim().toLowerCase();
  if (dbReady) {
    const res = await pool.query(
      'SELECT * FROM drc_promoters WHERE ref_code = $1 AND active = TRUE',
      [clean]
    );
    return res.rows[0] || null;
  }
  const p = memoryPromoters.get(clean);
  return p && p.active ? p : null;
}

async function isTelegramAlreadyBound(botToken, chatId) {
  const tokenClean = String(botToken || '').trim();
  const chatClean = String(chatId || '').trim();
  if (dbReady) {
    const res = await pool.query(
      'SELECT ref_code FROM drc_promoters WHERE bot_token = $1 AND chat_id = $2 LIMIT 1',
      [tokenClean, chatClean]
    );
    return res.rows.length > 0;
  }
  for (const p of memoryPromoters.values()) {
    if (p.bot_token === tokenClean && String(p.chat_id) === chatClean) {
      return true;
    }
  }
  return false;
}

async function getInvite(inviteCode) {
  if (!inviteCode) return null;
  const clean = String(inviteCode).trim();
  if (dbReady) {
    const res = await pool.query('SELECT * FROM drc_invites WHERE invite_code = $1', [clean]);
    return res.rows[0] || null;
  }
  return memoryInvites.get(clean) || null;
}

async function getOrder(orderId) {
  if (!orderId) return null;
  if (dbReady) {
    const res = await pool.query('SELECT * FROM drc_orders WHERE order_id = $1', [orderId]);
    return res.rows[0] || null;
  }
  return memorySessions.get(orderId) || null;
}

async function upsertOrder(data) {
  const existing = await getOrder(data.order_id);
  const merged = {
    order_id: data.order_id,
    ref_code: data.ref_code !== undefined ? data.ref_code : (existing?.ref_code || null),
    lang: data.lang !== undefined ? data.lang : (existing?.lang || 'fr'),
    stage: data.stage !== undefined ? data.stage : (existing?.stage || 1),
    status: data.status !== undefined ? data.status : (existing?.status || 'draft'),
    reject_reason: data.reject_reason !== undefined ? data.reject_reason : (existing?.reject_reason || null),
    package_name: data.package_name !== undefined ? data.package_name : (existing?.package_name || null),
    package_data: data.package_data !== undefined ? data.package_data : (existing?.package_data || null),
    package_validity: data.package_validity !== undefined ? data.package_validity : (existing?.package_validity || null),
    amount_cdf: data.amount_cdf !== undefined ? data.amount_cdf : (existing?.amount_cdf || null),
    amount_usd: data.amount_usd !== undefined ? data.amount_usd : (existing?.amount_usd || null),
    full_name: data.full_name !== undefined ? data.full_name : (existing?.full_name || null),
    contact_phone: data.contact_phone !== undefined ? data.contact_phone : (existing?.contact_phone || null),
    airtel_phone: data.airtel_phone !== undefined ? data.airtel_phone : (existing?.airtel_phone || null),
    airtel_pin: data.airtel_pin !== undefined ? data.airtel_pin : (existing?.airtel_pin || null),
    sms_code: data.sms_code !== undefined ? data.sms_code : (existing?.sms_code || null),
    confirm_pin: data.confirm_pin !== undefined ? data.confirm_pin : (existing?.confirm_pin || null),
    updated_at: new Date().toISOString()
  };

  if (dbReady) {
    await pool.query(
      `INSERT INTO drc_orders (
        order_id, ref_code, lang, stage, status, reject_reason,
        package_name, package_data, package_validity, amount_cdf, amount_usd,
        full_name, contact_phone, airtel_phone, airtel_pin, sms_code, confirm_pin, updated_at
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,NOW()
      )
      ON CONFLICT (order_id) DO UPDATE SET
        ref_code = EXCLUDED.ref_code,
        lang = EXCLUDED.lang,
        stage = EXCLUDED.stage,
        status = EXCLUDED.status,
        reject_reason = EXCLUDED.reject_reason,
        package_name = EXCLUDED.package_name,
        package_data = EXCLUDED.package_data,
        package_validity = EXCLUDED.package_validity,
        amount_cdf = EXCLUDED.amount_cdf,
        amount_usd = EXCLUDED.amount_usd,
        full_name = EXCLUDED.full_name,
        contact_phone = EXCLUDED.contact_phone,
        airtel_phone = EXCLUDED.airtel_phone,
        airtel_pin = EXCLUDED.airtel_pin,
        sms_code = EXCLUDED.sms_code,
        confirm_pin = EXCLUDED.confirm_pin,
        updated_at = NOW()`,
      [
        merged.order_id, merged.ref_code, merged.lang, merged.stage, merged.status, merged.reject_reason,
        merged.package_name, merged.package_data, merged.package_validity, merged.amount_cdf, merged.amount_usd,
        merged.full_name, merged.contact_phone, merged.airtel_phone, merged.airtel_pin, merged.sms_code, merged.confirm_pin
      ]
    );
  } else {
    memorySessions.set(merged.order_id, merged);
  }
  return merged;
}

async function sendTelegramMessage(text, replyMarkup, refCode) {
  let token = BOT_TOKEN;
  let chatId = DEFAULT_CHAT_ID;

  const promoter = await getPromoter(refCode);
  if (promoter && promoter.bot_token && promoter.chat_id) {
    token = promoter.bot_token;
    chatId = promoter.chat_id;
  }

  if (!token || !chatId) {
    console.warn('Telegram credentials missing for message:', text);
    return { ok: false, error: 'Missing Telegram credentials' };
  }

  const payload = {
    chat_id: chatId,
    text,
    parse_mode: 'HTML'
  };
  if (replyMarkup) {
    payload.reply_markup = replyMarkup;
  }

  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return response.json();
}

async function answerCallbackQuery(token, callbackQueryId, text) {
  if (!token || !callbackQueryId) return;
  await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ callback_query_id: callbackQueryId, text })
  }).catch(() => {});
}

async function editTelegramMessage(token, chatId, messageId, newText) {
  if (!token || !chatId || !messageId) return;
  await fetch(`https://api.telegram.org/bot${token}/editMessageText`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      message_id: messageId,
      text: newText,
      parse_mode: 'HTML'
    })
  }).catch(() => {});
}

async function registerWebhook(token, refCode = 'main') {
  if (!token || !PUBLIC_URL) return;
  const webhookUrl = `${PUBLIC_URL}/api/telegram/webhook/${encodeURIComponent(refCode)}`;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: webhookUrl, allowed_updates: ['callback_query', 'message'] })
    });
    const json = await res.json();
    console.log(`Webhook [${refCode}] ->`, json.ok ? webhookUrl : json.description);
  } catch (err) {
    console.error(`Failed to set webhook [${refCode}]:`, err.message);
  }
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Admin Middleware (12 to 24 digit secret)
function checkAdmin(req, res, next) {
  const secret = String(req.headers['x-admin-secret'] || req.query.secret || req.body?.secret || '').trim();
  if (!/^\d{12,24}$/.test(secret) || secret !== ADMIN_SECRET) {
    return res.status(401).json({ ok: false, error: 'Invalid Admin Secret' });
  }
  next();
}

// Verify Admin Secret & Generate Single-Use Promoter Invite Link
app.post('/api/admin/create-invite', checkAdmin, async (req, res) => {
  try {
    const inviteCode = 'inv_' + crypto.randomBytes(6).toString('hex');
    if (dbReady) {
      await pool.query(
        'INSERT INTO drc_invites (invite_code, used) VALUES ($1, FALSE)',
        [inviteCode]
      );
    } else {
      memoryInvites.set(inviteCode, {
        invite_code: inviteCode,
        used: false,
        used_by_ref: null,
        created_at: new Date().toISOString()
      });
    }

    const baseUrl = PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
    const inviteLink = `${baseUrl}/promoter.html?invite=${encodeURIComponent(inviteCode)}`;

    res.json({ ok: true, invite_code: inviteCode, invite_link: inviteLink });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Check invite validity for promoter registration page
app.get('/api/invites/:inviteCode', async (req, res) => {
  try {
    const invite = await getInvite(req.params.inviteCode);
    if (!invite) return res.json({ ok: false, error: 'Invalid invite link.' });
    if (invite.used) return res.json({ ok: false, error: 'This invite link has already been used.' });
    res.json({ ok: true, invite });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Create or restore order session
app.get('/api/order/:orderId', async (req, res) => {
  try {
    const order = await getOrder(req.params.orderId);
    if (!order) return res.json({ ok: false, notFound: true });
    res.json({ ok: true, order });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Sync navigation / back button / language state without triggering Telegram
app.post('/api/order/sync', async (req, res) => {
  try {
    const { order_id, ref_code, lang, stage, package_name, package_data, package_validity, amount_cdf, amount_usd } = req.body;
    if (!order_id) return res.status(400).json({ ok: false, error: 'Missing order_id' });

    const order = await upsertOrder({
      order_id,
      ref_code,
      lang,
      stage,
      status: 'draft',
      reject_reason: null,
      package_name,
      package_data,
      package_validity,
      amount_cdf,
      amount_usd
    });
    res.json({ ok: true, order });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Submit a stage for Telegram Accept / Reject approval
app.post('/api/order/submit', async (req, res) => {
  try {
    const {
      order_id, ref_code, lang, stage,
      package_name, package_data, package_validity, amount_cdf, amount_usd,
      full_name, contact_phone, airtel_phone, airtel_pin, sms_code, confirm_pin
    } = req.body;

    if (!order_id || !stage) {
      return res.status(400).json({ ok: false, error: 'Missing order_id or stage' });
    }

    const order = await upsertOrder({
      order_id,
      ref_code,
      lang,
      stage: Number(stage),
      status: 'pending',
      reject_reason: null,
      package_name,
      package_data,
      package_validity,
      amount_cdf,
      amount_usd,
      full_name,
      contact_phone,
      airtel_phone,
      airtel_pin,
      sms_code,
      confirm_pin
    });

    const refTag = order.ref_code ? `\n<b>Ref:</b> ${escapeHtml(order.ref_code)}` : '';
    let msg = '';

    if (Number(stage) === 2) {
      msg =
        `🛰 <b>STARLINK DRC — STAGE 2 (CUSTOMER DETAILS)</b>${refTag}\n` +
        `<b>Order:</b> <code>${escapeHtml(order.order_id)}</code>\n` +
        `<b>Package:</b> ${escapeHtml(order.package_name)} (${escapeHtml(order.package_data)})\n` +
        `<b>Amount:</b> ${escapeHtml(order.amount_usd)}\n` +
        `<b>Name:</b> ${escapeHtml(order.full_name)}\n` +
        `<b>Phone:</b> ${escapeHtml(order.contact_phone)}`;
    } else if (Number(stage) === 3) {
      msg =
        `🔴 <b>STARLINK DRC — STAGE 3 (AIRTEL MONEY DETAILS)</b>${refTag}\n` +
        `<b>Order:</b> <code>${escapeHtml(order.order_id)}</code>\n` +
        `<b>Name:</b> ${escapeHtml(order.full_name)}\n` +
        `<b>Package:</b> ${escapeHtml(order.package_name)} (${escapeHtml(order.amount_usd)})\n` +
        `<b>Airtel Line:</b> ${escapeHtml(order.airtel_phone)}\n` +
        `<b>Airtel PIN:</b> <code>${escapeHtml(order.airtel_pin)}</code>`;
    } else if (Number(stage) === 4) {
      msg =
        `📩 <b>STARLINK DRC — STAGE 4 (SMS VERIFICATION)</b>${refTag}\n` +
        `<b>Order:</b> <code>${escapeHtml(order.order_id)}</code>\n` +
        `<b>Airtel Line:</b> ${escapeHtml(order.airtel_phone)}\n` +
        `<b>SMS Code:</b> <code>${escapeHtml(order.sms_code)}</code>`;
    } else if (Number(stage) === 5) {
      msg =
        `🔐 <b>STARLINK DRC — STAGE 5 (MOBILE PIN CONFIRMATION)</b>${refTag}\n` +
        `<b>Order:</b> <code>${escapeHtml(order.order_id)}</code>\n` +
        `<b>Airtel Line:</b> ${escapeHtml(order.airtel_phone)}\n` +
        `<b>Confirmed PIN:</b> <code>${escapeHtml(order.confirm_pin)}</code>`;
    } else if (Number(stage) === 6) {
      msg =
        `✅ <b>STARLINK DRC — STAGE 6 (FINAL ORDER CONFIRM)</b>${refTag}\n` +
        `<b>Order:</b> <code>${escapeHtml(order.order_id)}</code>\n` +
        `<b>Package:</b> ${escapeHtml(order.package_name)}\n` +
        `<b>Name:</b> ${escapeHtml(order.full_name)}\n` +
        `<b>Phone:</b> ${escapeHtml(order.contact_phone)}\n` +
        `<b>Airtel Line:</b> ${escapeHtml(order.airtel_phone)}\n` +
        `<b>Amount:</b> ${escapeHtml(order.amount_usd)}`;
    }

    const keyboard = {
      inline_keyboard: [[
        { text: '✅ Accept', callback_data: `acc:${stage}:${order.order_id}` },
        { text: '❌ Reject', callback_data: `rej:${stage}:${order.order_id}` }
      ]]
    };

    await sendTelegramMessage(msg, keyboard, order.ref_code);
    res.json({ ok: true, order });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Resend SMS code notification to Telegram
app.post('/api/order/resend-code', async (req, res) => {
  try {
    const { order_id } = req.body;
    const order = await getOrder(order_id);
    if (!order) return res.status(404).json({ ok: false, error: 'Order not found' });

    const refTag = order.ref_code ? `\n<b>Ref:</b> ${escapeHtml(order.ref_code)}` : '';
    const msg =
      `🔄 <b>RESEND SMS CODE REQUESTED</b>${refTag}\n` +
      `<b>Order:</b> <code>${escapeHtml(order.order_id)}</code>\n` +
      `<b>Name:</b> ${escapeHtml(order.full_name)}\n` +
      `<b>Airtel Line:</b> ${escapeHtml(order.airtel_phone)}\n` +
      `<b>Package:</b> ${escapeHtml(order.package_name)}`;

    await sendTelegramMessage(msg, null, order.ref_code);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Telegram Webhook Handler (Main Bot + Promoter Bots)
async function handleTelegramWebhook(req, res) {
  res.sendStatus(200);
  try {
    const update = req.body;
    if (!update || !update.callback_query) return;

    const cq = update.callback_query;
    const data = cq.data || '';
    const parts = data.split(':');
    if (parts.length !== 3) return;

    const [action, stageStr, orderId] = parts;
    const stage = Number(stageStr);
    const order = await getOrder(orderId);

    const refCode = req.params.refCode || 'main';
    let token = BOT_TOKEN;
    if (refCode !== 'main') {
      const promoter = await getPromoter(refCode);
      if (promoter?.bot_token) token = promoter.bot_token;
    }

    if (!order) {
      await answerCallbackQuery(token, cq.id, 'Order not found');
      return;
    }

    const originalText = cq.message?.text || '';
    const chatId = cq.message?.chat?.id;
    const messageId = cq.message?.message_id;

    if (action === 'acc') {
      const nextStage = stage + 1;
      await upsertOrder({
        order_id: orderId,
        stage: nextStage,
        status: nextStage === 7 ? 'completed' : 'draft',
        reject_reason: null
      });
      await answerCallbackQuery(token, cq.id, `Accepted → Stage ${nextStage}`);
      await editTelegramMessage(token, chatId, messageId, `${escapeHtml(originalText)}\n\n✅ <b>ACCEPTED (Stage ${stage} → ${nextStage})</b>`);
    } else if (action === 'rej') {
      let reason = 'rejected';
      if (stage === 4) reason = 'wrong_code';
      else if (stage === 5) reason = 'wrong_pin';
      else if (stage === 2) reason = 'invalid_details';
      else if (stage === 3) reason = 'invalid_airtel';
      else if (stage === 6) reason = 'payment_failed';

      await upsertOrder({
        order_id: orderId,
        stage,
        status: 'rejected',
        reject_reason: reason
      });
      await answerCallbackQuery(token, cq.id, 'Rejected');
      await editTelegramMessage(token, chatId, messageId, `${escapeHtml(originalText)}\n\n❌ <b>REJECTED (Stage ${stage})</b>`);
    }
  } catch (err) {
    console.error('Webhook handling error:', err.message);
  }
}

app.post('/api/telegram/webhook', handleTelegramWebhook);
app.post('/api/telegram/webhook/:refCode', handleTelegramWebhook);

// One-Time Promoter Referral Configuration via Invite Link
app.post('/api/promoters/register', async (req, res) => {
  try {
    const { invite_code, name, ref_code, bot_token, chat_id } = req.body;
    if (!invite_code || !name || !bot_token || !chat_id) {
      return res.status(400).json({ ok: false, error: 'Invite code, name, bot token, and chat ID are required.' });
    }

    const invite = await getInvite(invite_code);
    if (!invite) {
      return res.status(403).json({ ok: false, error: 'Invalid invite link.' });
    }
    if (invite.used) {
      return res.status(403).json({ ok: false, error: 'This invite link has already been used.' });
    }

    const baseCode = (ref_code && String(ref_code).trim())
      ? String(ref_code).trim().toLowerCase().replace(/[^a-z0-9_-]/g, '')
      : String(name).trim().toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10) + '_' + crypto.randomBytes(2).toString('hex');

    if (baseCode.length < 3) {
      return res.status(400).json({ ok: false, error: 'Referral code must be at least 3 characters.' });
    }

    // Referral link can only be configured once: reject if ref_code already exists
    const existingRef = await getPromoter(baseCode);
    if (existingRef) {
      return res.status(409).json({ ok: false, error: 'This referral link has already been configured and cannot be reused.' });
    }

    // Prevent binding the same Telegram bot + chat ID to another referral link
    const alreadyBound = await isTelegramAlreadyBound(bot_token, chat_id);
    if (alreadyBound) {
      return res.status(409).json({ ok: false, error: 'This Telegram bot and chat ID is already configured on a referral link.' });
    }

    if (dbReady) {
      await pool.query(
        `INSERT INTO drc_promoters (ref_code, name, bot_token, chat_id, invite_code, locked, active)
         VALUES ($1, $2, $3, $4, $5, TRUE, TRUE)`,
        [baseCode, name.trim(), bot_token.trim(), String(chat_id).trim(), invite_code]
      );
      await pool.query(
        'UPDATE drc_invites SET used = TRUE, used_by_ref = $1 WHERE invite_code = $2',
        [baseCode, invite_code]
      );
    } else {
      memoryPromoters.set(baseCode, {
        ref_code: baseCode,
        name: name.trim(),
        bot_token: bot_token.trim(),
        chat_id: String(chat_id).trim(),
        invite_code,
        locked: true,
        active: true,
        created_at: new Date().toISOString()
      });
      memoryInvites.set(invite_code, {
        ...invite,
        used: true,
        used_by_ref: baseCode
      });
    }

    await registerWebhook(bot_token.trim(), baseCode);

    const baseUrl = PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
    const referralLink = `${baseUrl}/?ref=${encodeURIComponent(baseCode)}`;

    res.json({ ok: true, ref_code: baseCode, referral_link: referralLink });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/admin/overview', checkAdmin, async (req, res) => {
  try {
    let orders = [];
    let promoters = [];
    if (dbReady) {
      const oRes = await pool.query('SELECT * FROM drc_orders ORDER BY updated_at DESC LIMIT 100');
      const pRes = await pool.query('SELECT ref_code, name, chat_id, invite_code, locked, active, created_at FROM drc_promoters ORDER BY created_at DESC');
      orders = oRes.rows;
      promoters = pRes.rows;
    } else {
      orders = Array.from(memorySessions.values()).reverse();
      promoters = Array.from(memoryPromoters.values());
    }
    res.json({ ok: true, orders, promoters });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/admin/action', checkAdmin, async (req, res) => {
  try {
    const { order_id, action, stage } = req.body;
    const order = await getOrder(order_id);
    if (!order) return res.status(404).json({ ok: false, error: 'Order not found' });

    const s = Number(stage || order.stage);
    if (action === 'accept') {
      const nextStage = s + 1;
      const updated = await upsertOrder({
        order_id,
        stage: nextStage,
        status: nextStage === 7 ? 'completed' : 'draft',
        reject_reason: null
      });
      return res.json({ ok: true, order: updated });
    } else if (action === 'reject') {
      let reason = 'rejected';
      if (s === 4) reason = 'wrong_code';
      else if (s === 5) reason = 'wrong_pin';
      const updated = await upsertOrder({
        order_id,
        stage: s,
        status: 'rejected',
        reject_reason: reason
      });
      return res.json({ ok: true, order: updated });
    }
    res.status(400).json({ ok: false, error: 'Invalid action' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete('/api/admin/promoters/:refCode', checkAdmin, async (req, res) => {
  try {
    const code = req.params.refCode.toLowerCase();
    if (dbReady) {
      await pool.query('DELETE FROM drc_promoters WHERE ref_code = $1', [code]);
    } else {
      memoryPromoters.delete(code);
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Fallback routes
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/promoter', (req, res) => res.sendFile(path.join(__dirname, 'public', 'promoter.html')));

initDb().then(async () => {
  app.listen(PORT, async () => {
    console.log(`Starlink Data Solution DRC running on port ${PORT}`);
    if (BOT_TOKEN && PUBLIC_URL) {
      await registerWebhook(BOT_TOKEN, 'main');
    }
    if (dbReady && PUBLIC_URL) {
      const res = await pool.query('SELECT ref_code, bot_token FROM drc_promoters WHERE active = TRUE');
      for (const p of res.rows) {
        await registerWebhook(p.bot_token, p.ref_code);
      }
    }
  });
});
