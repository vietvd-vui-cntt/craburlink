const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const BASE = (process.env.BASE_DOMAIN || 'craburlink').toLowerCase();
const PORT = process.env.PORT || 3000;
// subdomain: abc.BASE_DOMAIN (cần wildcard DNS) | path: host/r/abc (chạy được trên hosting miễn phí)
const STYLE = process.env.LINK_STYLE === 'path' ? 'path' : 'subdomain';
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5, idleTimeoutMillis: 10000 });
// Database miễn phí (Neon) tự ngắt kết nối khi rảnh: không để lỗi này làm sập ứng dụng
pool.on('error', (e) => console.error('Kết nối DB bị ngắt, sẽ tự kết nối lại:', e.message));
const RESERVED = new Set(['www', 'api', 'admin', 'mail', 'static']);
const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

const NOT_FOUND = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Không tìm thấy</title>
<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#050102;color:#ff4d63;font:22px monospace;text-align:center;padding:24px">
<div><h1 style="font-size:2.4rem;margin:0 0 8px">404</h1><p>Liên kết này không tồn tại hoặc đã bị xóa.</p>
<p><a style="color:#ff6074" href="//${BASE}/">Tạo liên kết mới</a></p></div></body>`;

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '10kb' }));

async function initDb() {
  for (let i = 0; i < 30; i++) {
    try {
      await pool.query(`CREATE TABLE IF NOT EXISTS links (
        code TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        clicks INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
      return;
    } catch (e) {
      console.log('Đang chờ database...');
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw new Error('Không kết nối được database');
}

async function go(code, res) {
  const r = await pool.query('UPDATE links SET clicks = clicks + 1 WHERE code = $1 RETURNING url', [code]);
  if (!r.rowCount) return res.status(404).type('html').send(NOT_FOUND);
  res.redirect(302, r.rows[0].url);
}

// code.BASE_DOMAIN -> chuyển hướng
app.use((req, res, next) => {
  const host = (req.hostname || '').toLowerCase();
  const suffix = '.' + BASE;
  if (host.endsWith(suffix)) {
    const code = host.slice(0, -suffix.length);
    if (/^[a-z0-9-]+$/.test(code) && !RESERVED.has(code)) return go(code, res).catch(next);
  }
  next();
});

// Giới hạn 20 lượt tạo / phút / IP
const hits = new Map();
setInterval(() => hits.clear(), 10 * 60 * 1000).unref();
function limit(req, res, next) {
  const now = Date.now();
  const arr = (hits.get(req.ip) || []).filter((t) => now - t < 60000);
  if (arr.length >= 20) return res.status(429).json({ error: 'Bạn thao tác quá nhanh. Hãy thử lại sau ít phút.' });
  arr.push(now);
  hits.set(req.ip, arr);
  next();
}

function gen() {
  return Array.from(crypto.randomBytes(6), (b) => ALPHABET[b % 32]).join('');
}

app.get('/healthz', (req, res) => res.send('ok'));
app.get('/api/config', (req, res) => res.json({ base: BASE, style: STYLE }));
app.get('/r/:code', (req, res, next) => go(String(req.params.code).toLowerCase(), res).catch(next));

app.post('/api/links', limit, async (req, res, next) => {
  try {
    const bad = (msg, code = 400) => res.status(code).json({ error: msg });
    let u;
    try { u = new URL(String(req.body.url || '').trim()); } catch (e) { return bad('Liên kết chưa hợp lệ.'); }
    if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.') || u.href.length > 2048) return bad('Liên kết chưa hợp lệ.');
    const h = u.hostname.toLowerCase();
    if (h === BASE || h.endsWith('.' + BASE)) return bad('Không thể rút gọn liên kết craburlink.');

    const alias = String(req.body.alias || '').trim().toLowerCase();
    let code = null;
    if (alias) {
      if (!/^[a-z0-9-]{3,24}$/.test(alias) || RESERVED.has(alias)) return bad('Tên tùy chọn chỉ gồm chữ thường, số, dấu gạch ngang, dài 3–24 ký tự.');
      const r = await pool.query('INSERT INTO links (code, url) VALUES ($1, $2) ON CONFLICT DO NOTHING', [alias, u.href]);
      if (!r.rowCount) return bad('Tên này đã được dùng. Hãy chọn tên khác.', 409);
      code = alias;
    } else {
      for (let i = 0; i < 5 && !code; i++) {
        const c = gen();
        const r = await pool.query('INSERT INTO links (code, url) VALUES ($1, $2) ON CONFLICT DO NOTHING', [c, u.href]);
        if (r.rowCount) code = c;
      }
      if (!code) return bad('Không tạo được mã. Hãy thử lại.', 500);
    }
    res.status(201).json({ code, url: u.href, short: STYLE === 'path' ? `${req.get('host')}/r/${code}` : `${code}.${BASE}` });
  } catch (e) { next(e); }
});

app.get('/api/links', async (req, res, next) => {
  try {
    const codes = String(req.query.codes || '').toLowerCase().split(',').filter((c) => /^[a-z0-9-]{3,24}$/.test(c)).slice(0, 50);
    if (!codes.length) return res.json([]);
    const r = await pool.query('SELECT code, clicks FROM links WHERE code = ANY($1)', [codes]);
    res.json(r.rows);
  } catch (e) { next(e); }
});

app.use(express.static(path.join(__dirname, 'web')));

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Lỗi máy chủ.' });
});

initDb().then(() => app.listen(PORT, () => console.log(`craburlink chạy tại cổng ${PORT}, domain: *.${BASE}`)));
