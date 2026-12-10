'use strict';
// Сервер такси без внешних зависимостей: node server/server.js
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const PORT = +process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, '..', 'data.json');
const INVITE = process.env.DRIVER_INVITE || '';          // код приглашения для водителей (если задан)
const TRUST_PROXY = process.env.TRUST_PROXY === '1';      // брать IP из X-Forwarded-For (за прокси хостинга)
const CITY = { lat: 49.4667, lng: 57.4167, radiusKm: 150 };
const TARIFFS = [{ b: 350, k: 110, min: 500 }, { b: 450, k: 150, min: 650 }];
const ACTIVE = ['searching', 'accepted', 'arrived', 'riding'];
const DRIVER_ACTIVE = ['accepted', 'arrived', 'riding'];

/* ---------- хранилище: память + файл ---------- */
let db = { orders: {}, drivers: {}, sessions: {} };
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); } catch (e) { /* первый запуск */ }
let dirty = false;
const save = () => { dirty = true; };
function flush() {
  if (!dirty) return; dirty = false;
  try { fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(db)); fs.renameSync(DATA_FILE + '.tmp', DATA_FILE); }
  catch (e) { console.error('Не удалось сохранить данные:', e.message); }
}
setInterval(flush, 2000).unref();
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { flush(); process.exit(0); });

/* ---------- утилиты ---------- */
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const rid = () => crypto.randomBytes(12).toString('hex');
const num = (v, min, max) => typeof v === 'number' && isFinite(v) && v >= min && v <= max;
const str = (v, n = 200) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const PHONE = /^\+?[\d\s()\-]{7,18}$/;
const normPhone = p => p.replace(/[^\d+]/g, '');
function haversine(a, b) {
  const R = 6371, r = x => x * Math.PI / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const price = (km, t) => Math.max(TARIFFS[t].min, Math.round((TARIFFS[t].b + km * TARIFFS[t].k) / 50) * 50);
const hits = new Map();
function limited(key, max, ms) {
  const n = Date.now(), a = (hits.get(key) || []).filter(t => n - t < ms); a.push(n); hits.set(key, a); return a.length > max;
}
setInterval(() => hits.clear(), 600000).unref();
const ipOf = req => (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?';

function hashPin(pin, salt) { return crypto.scryptSync(pin, salt, 32).toString('hex'); }
function point(p) {
  if (!p || !num(p.lat, -90, 90) || !num(p.lng, -180, 180)) return null;
  const q = { lat: p.lat, lng: p.lng };
  if (haversine(q, CITY) > CITY.radiusKm) return null;
  return q;
}

/* ---------- представления ---------- */
function driverLoc(d) { return d.loc && Date.now() - d.loc.t < 60000 ? { lat: d.loc.lat, lng: d.loc.lng } : null; }
const forPassenger = o => {
  const d = o.driverId && db.drivers[o.driverId];
  return {
    id: o.id, status: o.status, price: o.price, dist: o.dist, dur: o.dur, tariff: o.tariff, from: o.from, to: o.to,
    driver: d ? { name: d.name, car: d.car, plate: d.plate, phone: d.phone, loc: driverLoc(d) } : null
  };
};
const forDriverList = o => ({ id: o.id, price: o.price, dist: o.dist, dur: o.dur, tariff: o.tariff, from: o.from, to: o.to, created: o.created });
const forDriverActive = o => Object.assign(forDriverList(o), { status: o.status, phone: o.phone });

/* ---------- обычная уборка ---------- */
setInterval(() => {
  const now = Date.now();
  for (const o of Object.values(db.orders)) {
    const age = now - o.created;
    if (o.status === 'searching' && age > 15 * 60000) { o.status = 'expired'; save(); }
    else if (ACTIVE.includes(o.status) && age > 6 * 3600000) { o.status = 'expired'; save(); }
    else if (!ACTIVE.includes(o.status) && age > 30 * 86400000) { delete db.orders[o.id]; save(); }
  }
}, 30000).unref();

/* ---------- http ---------- */
const send = (res, code, obj) => {
  const s = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(s);
};
const fail = (res, code, msg, extra) => send(res, code, Object.assign({ error: msg }, extra));
function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > 20000) { reject(new Error('Слишком большой запрос')); req.destroy(); } });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(new Error('Некорректный JSON')); } });
  });
}
function authDriver(req) {
  const m = /^Bearer ([a-f0-9]{48})$/.exec(req.headers.authorization || '');
  const id = m && db.sessions[sha(m[1])];
  const d = id && db.drivers[id];
  return d || null;
}
const driversOnline = () => Object.values(db.drivers).filter(d => d.seen && Date.now() - d.seen < 30000).length;
const activeOf = d => Object.values(db.orders).find(o => o.driverId === d.id && DRIVER_ACTIVE.includes(o.status));

async function api(req, res, p, q) {
  const ip = ipOf(req), M = req.method;
  let m;

  if (M === 'GET' && p === '/api/status') return send(res, 200, { driversOnline: driversOnline() });

  /* --- пассажир --- */
  if (M === 'POST' && p === '/api/orders') {
    if (limited('ord:' + ip, 10, 60000)) return fail(res, 429, 'Слишком много заказов, подождите минуту');
    const b = await readBody(req);
    const phone = str(b.phone, 20);
    if (!PHONE.test(phone)) return fail(res, 400, 'Укажите телефон');
    const t = b.tariff;
    if (t !== 0 && t !== 1) return fail(res, 400, 'Неверный тариф');
    const from = point(b.from), to = point(b.to);
    if (!from || !to) return fail(res, 400, 'Точки должны быть в районе Кандыагаша');
    const pn = normPhone(phone);
    if (Object.values(db.orders).some(o => o.phoneN === pn && ACTIVE.includes(o.status)))
      return fail(res, 409, 'У вас уже есть активный заказ');
    const km = Math.max(num(b.dist, 0, 200) ? b.dist : 0, haversine(from, to));   // цену считает сервер
    const o = {
      id: rid(), phone, phoneN: pn, tariff: t, dist: +km.toFixed(2),
      dur: num(b.dur, 1, 300) ? Math.round(b.dur) : Math.max(2, Math.round(km * 2)),
      price: price(km, t),
      from: Object.assign(from, { address: str(b.from.address) }),
      to: Object.assign(to, { address: str(b.to.address) }),
      status: 'searching', driverId: null, created: Date.now()
    };
    db.orders[o.id] = o; save();
    return send(res, 201, Object.assign(forPassenger(o), { driversOnline: driversOnline() }));
  }
  if ((m = /^\/api\/orders\/([a-f0-9]{24})(\/cancel)?$/.exec(p))) {
    const o = db.orders[m[1]];
    if (!o) return fail(res, 404, 'Заказ не найден');
    if (M === 'GET' && !m[2]) return send(res, 200, forPassenger(o));
    if (M === 'POST' && m[2]) {
      if (!['searching', 'accepted', 'arrived'].includes(o.status)) return fail(res, 409, 'Заказ уже нельзя отменить');
      o.status = 'cancelled'; save(); return send(res, 200, forPassenger(o));
    }
  }

  /* --- водитель: вход --- */
  if (M === 'POST' && p === '/api/drivers/register') {
    if (limited('reg:' + ip, 5, 600000)) return fail(res, 429, 'Слишком много попыток');
    const b = await readBody(req);
    if (INVITE && b.invite !== INVITE) return fail(res, 403, 'Неверный код приглашения');
    const phone = str(b.phone, 20), name = str(b.name, 40), car = str(b.car, 60), plate = str(b.plate, 15).toUpperCase(), pin = str(b.pin, 8);
    if (!PHONE.test(phone) || !name || !car || !plate) return fail(res, 400, 'Заполните все поля');
    if (!/^\d{4,6}$/.test(pin)) return fail(res, 400, 'PIN: от 4 до 6 цифр');
    const pn = normPhone(phone);
    if (Object.values(db.drivers).some(d => d.phoneN === pn)) return fail(res, 409, 'Этот телефон уже зарегистрирован');
    const salt = crypto.randomBytes(16).toString('hex');
    const d = { id: rid(), name, phone, phoneN: pn, car, plate, salt, pin: hashPin(pin, salt), loc: null, seen: 0 };
    db.drivers[d.id] = d;
    const token = crypto.randomBytes(24).toString('hex'); db.sessions[sha(token)] = d.id; save();
    return send(res, 201, { token, name: d.name });
  }
  if (M === 'POST' && p === '/api/drivers/login') {
    const b = await readBody(req);
    const pn = normPhone(str(b.phone, 20));
    if (limited('login:' + ip, 10, 600000) || limited('login:' + pn, 10, 600000)) return fail(res, 429, 'Слишком много попыток, подождите 10 минут');
    const d = Object.values(db.drivers).find(x => x.phoneN === pn);
    const ok = d && crypto.timingSafeEqual(Buffer.from(hashPin(str(b.pin, 8), d.salt), 'hex'), Buffer.from(d.pin, 'hex'));
    if (!ok) return fail(res, 401, 'Неверный телефон или PIN');
    const token = crypto.randomBytes(24).toString('hex'); db.sessions[sha(token)] = d.id; save();
    return send(res, 200, { token, name: d.name });
  }

  /* --- водитель: работа --- */
  if (p.startsWith('/api/driver/')) {
    const d = authDriver(req);
    if (!d) return fail(res, 401, 'Нужно войти');

    if (M === 'GET' && p === '/api/driver/state') {
      if (q.get('online') === '1') d.seen = Date.now();
      const a = activeOf(d);
      const orders = Object.values(db.orders).filter(o => o.status === 'searching').sort((x, y) => x.created - y.created).slice(0, 20).map(forDriverList);
      return send(res, 200, { me: { name: d.name, car: d.car, plate: d.plate, phone: d.phone }, active: a ? forDriverActive(a) : null, orders: a ? [] : orders });
    }
    if (M === 'POST' && p === '/api/driver/location') {
      const b = await readBody(req);
      if (!num(b.lat, -90, 90) || !num(b.lng, -180, 180)) return fail(res, 400, 'Неверные координаты');
      d.loc = { lat: b.lat, lng: b.lng, t: Date.now() };
      return send(res, 200, { ok: true });
    }
    if (M === 'POST' && p === '/api/driver/logout') {
      for (const [h, id] of Object.entries(db.sessions)) if (id === d.id) delete db.sessions[h];
      save(); return send(res, 200, { ok: true });
    }
    if ((m = /^\/api\/driver\/orders\/([a-f0-9]{24})\/(accept|status|release)$/.exec(p)) && M === 'POST') {
      const o = db.orders[m[1]];
      if (!o) return fail(res, 404, 'Заказ не найден');
      if (m[2] === 'accept') {
        if (activeOf(d)) return fail(res, 409, 'Сначала завершите текущий заказ');
        if (o.status !== 'searching') return fail(res, 409, 'Заказ уже занят или отменён');
        o.status = 'accepted'; o.driverId = d.id; save();
        return send(res, 200, forDriverActive(o));
      }
      if (o.driverId !== d.id) return fail(res, 403, 'Это не ваш заказ');
      if (m[2] === 'release') {
        if (!['accepted', 'arrived'].includes(o.status)) return fail(res, 409, 'Отказаться уже нельзя');
        o.status = 'searching'; o.driverId = null; save();
        return send(res, 200, { ok: true });
      }
      const b = await readBody(req);
      const next = { accepted: 'arrived', arrived: 'riding', riding: 'done' }[o.status];
      if (!next || b.status !== next) return fail(res, 409, 'Неверный порядок статусов');
      o.status = next; save();
      return send(res, 200, forDriverActive(o));
    }
  }
  return fail(res, 404, 'Не найдено');
}

/* ---------- статика ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const ROOT = path.join(__dirname, '..');
function serveFile(res, file) {
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Не найдено'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    res.end(buf);
  });
}
function serveStatic(res, p) {
  if (p === '/config.js') {
    const k = process.env.YANDEX_API_KEY, g = process.env.YANDEX_GEO_KEY;
    if (k || g) {
      res.writeHead(200, { 'Content-Type': MIME['.js'], 'Cache-Control': 'no-store' });
      return res.end('window.CONFIG=' + JSON.stringify({ API_KEY: k || '', GEO_KEY: g || '' }) + ';');
    }
    const f = path.join(ROOT, 'passenger', 'config.js');
    if (fs.existsSync(f)) return serveFile(res, f);
    res.writeHead(200, { 'Content-Type': MIME['.js'] }); return res.end('window.CONFIG={};');
  }
  if (p === '/driver') { res.writeHead(301, { Location: '/driver/' }); return res.end(); }
  const dir = p.startsWith('/driver/') ? 'driver' : 'passenger';
  let rel = p.startsWith('/driver/') ? p.slice(8) : p.slice(1);
  if (!rel || rel.endsWith('/')) rel += 'index.html';
  const base = path.join(ROOT, dir), file = path.normalize(path.join(base, rel));
  if (!file.startsWith(base + path.sep)) { res.writeHead(403); return res.end(); }
  if (path.basename(file) === 'config.js') { res.writeHead(404); return res.end(); }   // ключи отдаются только через /config.js
  serveFile(res, file);
}

const server = http.createServer(async (req, res) => {
  try {
    const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.startsWith('/api/')) return await api(req, res, p, new URL(req.url, 'http://x').searchParams);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    serveStatic(res, p);
  } catch (e) {
    if (!res.headersSent) fail(res, /JSON|большой/.test(e.message) ? 400 : 500, /JSON|большой/.test(e.message) ? e.message : 'Ошибка сервера');
    if (!/JSON|большой/.test(e.message)) console.error(e);
  }
});
server.listen(PORT, () => console.log('Жол такси: http://localhost:' + PORT + '  (водители: /driver/)'));
