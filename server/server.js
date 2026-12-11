'use strict';
// Сервер такси: node server/server.js
// Зависимости нужны только для PostgreSQL (pg). Без DATABASE_URL работает на одном файле.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { fileStore, pgStore } = require('./storage');
const { createBot } = require('./telegram');

const PORT = +process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, '..', 'data.json');
const INVITE = process.env.DRIVER_INVITE || '';              // код приглашения для водителей (если задан)
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';           // пароль панели диспетчера (если не задан, панель выключена)
const TRUST_PROXY = process.env.TRUST_PROXY === '1';          // брать IP из X-Forwarded-For (за прокси хостинга)
const TZ = +(process.env.TZ_OFFSET_HOURS || 5);              // часовой пояс для «сегодня» (Актобе: +5)
const CITY = { lat: 49.4667, lng: 57.4167, radiusKm: 150 };
const TARIFFS = [{ b: 350, k: 110, min: 500 }, { b: 450, k: 150, min: 650 }];
const ACTIVE = ['searching', 'accepted', 'arrived', 'riding'];
const DRIVER_ACTIVE = ['accepted', 'arrived', 'riding'];

/* ---------- хранилище: данные в памяти, снимок в файл или PostgreSQL ---------- */
const db = { orders: {}, drivers: {}, sessions: {}, tgCodes: {} };
let store, dirty = false, saving = false;
function makeStore() {
  const url = process.env.DATABASE_URL;
  if (!url) return fileStore(DATA_FILE);
  const { Pool } = require('pg');
  const local = /localhost|127\.0\.0\.1/.test(url) || process.env.PGSSL === '0';
  return pgStore(new Pool({ connectionString: url, ssl: local ? false : { rejectUnauthorized: false } }));
}
const save = () => { dirty = true; };
async function flush() {
  if (!dirty || saving) return;
  dirty = false; saving = true;
  try { await store.save(db); } catch (e) { dirty = true; console.error('Не удалось сохранить данные:', e.message); }
  saving = false;
}
setInterval(flush, 2000).unref();
async function shutdown() {
  for (let i = 0; i < 50 && saving; i++) await new Promise(r => setTimeout(r, 100));
  try { await flush(); } catch (e) { /* ничего */ }
  process.exit(0);
}
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);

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
  return haversine(q, CITY) > CITY.radiusKm ? null : q;
}
const dayStart = () => { const n = Date.now() + TZ * 3600000; return n - (n % 86400000) - TZ * 3600000; };

/* ---------- представления ---------- */
const driverLoc = d => (d.loc && Date.now() - d.loc.t < 60000 ? { lat: d.loc.lat, lng: d.loc.lng } : null);
const forPassenger = o => {
  const d = o.driverId && db.drivers[o.driverId];
  return {
    id: o.id, status: o.status, price: o.price, dist: o.dist, dur: o.dur, tariff: o.tariff, from: o.from, to: o.to, bonus: o.bonus || 0, rated: o.rating || 0,
    driver: d ? { name: d.name, car: d.car, plate: d.plate, phone: d.phone, loc: driverLoc(d), rating: ratingOf(d) } : null
  };
};
const forDriverList = o => ({ id: o.id, price: o.price, dist: o.dist, dur: o.dur, tariff: o.tariff, from: o.from, to: o.to, created: o.created });
const forDriverActive = o => Object.assign(forDriverList(o), { status: o.status, phone: o.phone });
const activeOf = d => Object.values(db.orders).find(o => o.driverId === d.id && DRIVER_ACTIVE.includes(o.status));
const ratingOf = d => {
  const r = Object.values(db.orders).filter(o => o.driverId === d.id && o.rating);
  return r.length ? { avg: +(r.reduce((x, o) => x + o.rating, 0) / r.length).toFixed(1), count: r.length } : null;
};
function statsOf(d) {
  const t0 = dayStart(), w0 = t0 - 6 * 86400000, t = { count: 0, sum: 0 }, w = { count: 0, sum: 0 };
  for (const o of Object.values(db.orders)) {
    if (o.driverId !== d.id || o.status !== 'done') continue;
    const at = o.updated || o.created;
    if (at >= t0) { t.count++; t.sum += o.price; }
    if (at >= w0) { w.count++; w.sum += o.price; }
  }
  return { today: t, week: w, rating: ratingOf(d) };
}
const driversOnline = () => Object.values(db.drivers).filter(d => d.seen && Date.now() - d.seen < 30000 && !d.blocked).length;

/* ---------- действия над заказами (общие для приложения, бота и диспетчера) ---------- */
const bot = createBot({ db, save, activeOf, accept: acceptOrder, advance: advanceOrder, release: releaseOrder });

function acceptOrder(d, o, viaTg) {
  if (d.blocked) return { code: 403, error: 'Аккаунт заблокирован' };
  if (activeOf(d)) return { code: 409, error: 'Сначала завершите текущий заказ' };
  if (o.status !== 'searching') return { code: 409, error: 'Заказ уже занят или отменён' };
  o.status = 'accepted'; o.driverId = d.id; o.updated = Date.now(); save();
  bot.closeOrder(o, 'Заказ уже занят другим водителем', d.tgChat);
  if (!viaTg) bot.showCard(d, o);
  return { order: o };
}
function advanceOrder(d, o, to, viaTg) {
  if (o.driverId !== d.id) return { code: 403, error: 'Это не ваш заказ' };
  const next = { accepted: 'arrived', arrived: 'riding', riding: 'done' }[o.status];
  if (!next || to !== next) return { code: 409, error: 'Неверный порядок статусов' };
  o.status = next; o.updated = Date.now(); save();
  if (!viaTg) bot.showCard(d, o);
  return { order: o };
}
function releaseOrder(d, o) {
  if (o.driverId !== d.id) return { code: 403, error: 'Это не ваш заказ' };
  if (!['accepted', 'arrived'].includes(o.status)) return { code: 409, error: 'Отказаться уже нельзя' };
  o.status = 'searching'; o.driverId = null; save();
  bot.closeOrder(o, 'Вы отказались от заказа', null);
  bot.notifyNew(o, d.id);
  return { order: o };
}
function cancelOrder(o) {
  const d = o.driverId && db.drivers[o.driverId];
  o.status = 'cancelled'; o.updated = Date.now(); save();
  bot.closeOrder(o, 'Заказ отменён', null);
  if (d) bot.say(d.tgChat, 'Заказ отменён.');
  return { order: o };
}
function assignOrder(o, d) {
  if (d.blocked) return { code: 409, error: 'Водитель заблокирован' };
  if (activeOf(d) && activeOf(d).id !== o.id) return { code: 409, error: 'У водителя уже есть заказ' };
  if (!['searching', 'accepted', 'arrived'].includes(o.status)) return { code: 409, error: 'Заказ нельзя назначить' };
  const prev = o.driverId && db.drivers[o.driverId];
  o.status = 'accepted'; o.driverId = d.id; o.updated = Date.now(); save();
  bot.closeOrder(o, prev && prev.id !== d.id ? 'Заказ передан другому водителю' : 'Заказ уже занят другим водителем', null);
  bot.showCard(d, o);
  return { order: o };
}

/* ---------- обычная уборка ---------- */
setInterval(() => {
  const now = Date.now();
  for (const o of Object.values(db.orders)) {
    const age = now - o.created;
    if ((o.status === 'searching' && age > 15 * 60000) || (ACTIVE.includes(o.status) && age > 6 * 3600000)) {
      o.status = 'expired'; save(); bot.closeOrder(o, 'Заказ устарел', null);
    } else if (!ACTIVE.includes(o.status) && age > 30 * 86400000) { delete db.orders[o.id]; save(); }
  }
}, 30000).unref();

/* ---------- http ---------- */
const send = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(obj));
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
  return d && !d.blocked ? d : null;
}
function isAdmin(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  return !!(ADMIN_TOKEN && m && crypto.timingSafeEqual(crypto.createHash('sha256').update(m[1]).digest(), crypto.createHash('sha256').update(ADMIN_TOKEN).digest()));
}
function overview() {
  const t0 = dayStart(), all = Object.values(db.orders), today = all.filter(o => o.created >= t0), done = today.filter(o => o.status === 'done');
  const drivers = Object.values(db.drivers).map(d => ({
    id: d.id, name: d.name, phone: d.phone, car: d.car, plate: d.plate, online: !!(d.seen && Date.now() - d.seen < 30000),
    blocked: !!d.blocked, tg: !!d.tgChat, busy: !!activeOf(d), rating: ratingOf(d), doneTotal: all.filter(o => o.driverId === d.id && o.status === 'done').length
  }));
  const view = o => { const d = o.driverId && db.drivers[o.driverId]; return { id: o.id, status: o.status, price: o.price, dist: o.dist, created: o.created, phone: o.phone, from: o.from.address, to: o.to.address, driver: d ? d.name : null }; };
  const act = all.filter(o => ACTIVE.includes(o.status));
  return {
    stats: {
      today: today.length, done: done.length, cancelled: today.filter(o => o.status === 'cancelled' || o.status === 'expired').length,
      active: act.length, revenue: done.reduce((s, o) => s + o.price, 0), driversOnline: drivers.filter(d => d.online && !d.blocked).length, driversTotal: drivers.length
    },
    active: act.sort((a, b) => a.created - b.created).map(view),
    recent: [...all].sort((a, b) => b.created - a.created).slice(0, 50).map(view),
    drivers
  };
}
const issueToken = d => { const token = crypto.randomBytes(24).toString('hex'); db.sessions[sha(token)] = d.id; save(); return token; };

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
    if (Object.values(db.orders).some(o => o.phoneN === pn && ACTIVE.includes(o.status))) return fail(res, 409, 'У вас уже есть активный заказ');
    const km = Math.max(num(b.dist, 0, 200) ? b.dist : 0, haversine(from, to));   // цену считает сервер
    const o = {
      id: rid(), phone, phoneN: pn, tariff: t, dist: +km.toFixed(2),
      dur: num(b.dur, 1, 300) ? Math.round(b.dur) : Math.max(2, Math.round(km * 2)),
      price: price(km, t),
      from: Object.assign(from, { address: str(b.from.address) }),
      to: Object.assign(to, { address: str(b.to.address) }),
      status: 'searching', driverId: null, created: Date.now(), tgMsgs: []
    };
    db.orders[o.id] = o; save();
    bot.notifyNew(o);
    return send(res, 201, Object.assign(forPassenger(o), { driversOnline: driversOnline() }));
  }
  if ((m = /^\/api\/orders\/([a-f0-9]{24})(?:\/(cancel|rate|raise))?$/.exec(p))) {
    const o = db.orders[m[1]];
    if (!o) return fail(res, 404, 'Заказ не найден');
    if (M === 'GET' && !m[2]) return send(res, 200, forPassenger(o));
    if (M === 'POST' && m[2] === 'cancel') {
      if (!['searching', 'accepted', 'arrived'].includes(o.status)) return fail(res, 409, 'Заказ уже нельзя отменить');
      cancelOrder(o); return send(res, 200, forPassenger(o));
    }
    if (M === 'POST' && m[2] === 'rate') {
      const b = await readBody(req);
      if (!Number.isInteger(b.stars) || b.stars < 1 || b.stars > 5) return fail(res, 400, 'Оценка от 1 до 5');
      if (o.status !== 'done') return fail(res, 409, 'Оценить можно только завершённую поездку');
      if (o.rating) return fail(res, 409, 'Вы уже оценили эту поездку');
      o.rating = b.stars; save(); return send(res, 200, forPassenger(o));
    }
    if (M === 'POST' && m[2] === 'raise') {
      const b = await readBody(req);
      if (!Number.isInteger(b.add) || b.add < 50 || b.add > 500 || b.add % 50) return fail(res, 400, 'Повысить можно на 50, 100 и так далее до 500 ₸');
      if (o.status !== 'searching') return fail(res, 409, 'Цену можно повысить, пока ищется водитель');
      if (limited('raise:' + o.id, 10, 600000)) return fail(res, 429, 'Слишком часто');
      if ((o.bonus || 0) + b.add > 500) return fail(res, 409, 'Больше 500 ₸ добавить нельзя');
      o.bonus = (o.bonus || 0) + b.add; o.price += b.add; save();
      bot.refreshNew(o);
      return send(res, 200, forPassenger(o));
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
    const d = { id: rid(), name, phone, phoneN: pn, car, plate, salt, pin: hashPin(pin, salt), loc: null, seen: 0, blocked: false, tgChat: null, tgOn: true };
    db.drivers[d.id] = d;
    return send(res, 201, { token: issueToken(d), name: d.name });
  }
  if (M === 'POST' && p === '/api/drivers/login') {
    const b = await readBody(req);
    const pn = normPhone(str(b.phone, 20));
    if (limited('login:' + ip, 10, 600000) || limited('login:' + pn, 10, 600000)) return fail(res, 429, 'Слишком много попыток, подождите 10 минут');
    const d = Object.values(db.drivers).find(x => x.phoneN === pn);
    const ok = d && crypto.timingSafeEqual(Buffer.from(hashPin(str(b.pin, 8), d.salt), 'hex'), Buffer.from(d.pin, 'hex'));
    if (!ok) return fail(res, 401, 'Неверный телефон или PIN');
    if (d.blocked) return fail(res, 403, 'Аккаунт заблокирован. Обратитесь к диспетчеру');
    return send(res, 200, { token: issueToken(d), name: d.name });
  }

  /* --- водитель: работа --- */
  if (p.startsWith('/api/driver/')) {
    const d = authDriver(req);
    if (!d) return fail(res, 401, 'Нужно войти');

    if (M === 'GET' && p === '/api/driver/state') {
      if (q.get('online') === '1') d.seen = Date.now();
      const a = activeOf(d);
      const orders = Object.values(db.orders).filter(o => o.status === 'searching').sort((x, y) => x.created - y.created).slice(0, 20).map(forDriverList);
      return send(res, 200, {
        me: { name: d.name, car: d.car, plate: d.plate, phone: d.phone, stats: statsOf(d), tg: { enabled: bot.enabled, linked: !!d.tgChat, on: d.tgOn !== false } },
        active: a ? forDriverActive(a) : null, orders: a ? [] : orders
      });
    }
    if (M === 'POST' && p === '/api/driver/location') {
      const b = await readBody(req);
      if (!num(b.lat, -90, 90) || !num(b.lng, -180, 180)) return fail(res, 400, 'Неверные координаты');
      d.loc = { lat: b.lat, lng: b.lng, t: Date.now() };
      return send(res, 200, { ok: true });
    }
    if (M === 'POST' && p === '/api/driver/telegram-link') {
      if (!bot.enabled) return fail(res, 404, 'Telegram-бот не настроен');
      return send(res, 200, bot.linkCode(d));
    }
    if (M === 'POST' && p === '/api/driver/logout') {
      for (const [h, id] of Object.entries(db.sessions)) if (id === d.id) delete db.sessions[h];
      save(); return send(res, 200, { ok: true });
    }
    if ((m = /^\/api\/driver\/orders\/([a-f0-9]{24})\/(accept|status|release)$/.exec(p)) && M === 'POST') {
      const o = db.orders[m[1]];
      if (!o) return fail(res, 404, 'Заказ не найден');
      let r;
      if (m[2] === 'accept') r = acceptOrder(d, o);
      else if (m[2] === 'release') r = releaseOrder(d, o);
      else r = advanceOrder(d, o, (await readBody(req)).status);
      if (r.error) return fail(res, r.code, r.error);
      return send(res, 200, m[2] === 'release' ? { ok: true } : forDriverActive(o));
    }
  }

  /* --- диспетчер --- */
  if (p.startsWith('/api/admin/')) {
    if (!ADMIN_TOKEN) return fail(res, 404, 'Панель диспетчера выключена: задайте ADMIN_TOKEN');
    if (!isAdmin(req)) {
      if (limited('admfail:' + ip, 10, 600000)) return fail(res, 429, 'Слишком много попыток');
      return fail(res, 401, 'Неверный токен диспетчера');
    }
    if (M === 'GET' && p === '/api/admin/overview') return send(res, 200, overview());
    if ((m = /^\/api\/admin\/orders\/([a-f0-9]{24})\/(cancel|assign)$/.exec(p)) && M === 'POST') {
      const o = db.orders[m[1]];
      if (!o) return fail(res, 404, 'Заказ не найден');
      if (!ACTIVE.includes(o.status)) return fail(res, 409, 'Заказ уже завершён');
      if (m[2] === 'cancel') { cancelOrder(o); return send(res, 200, { ok: true }); }
      const d = db.drivers[str((await readBody(req)).driverId, 30)];
      if (!d) return fail(res, 404, 'Водитель не найден');
      const r = assignOrder(o, d);
      return r.error ? fail(res, r.code, r.error) : send(res, 200, { ok: true });
    }
    if ((m = /^\/api\/admin\/drivers\/([a-f0-9]{24})\/block$/.exec(p)) && M === 'POST') {
      const d = db.drivers[m[1]];
      if (!d) return fail(res, 404, 'Водитель не найден');
      d.blocked = !!(await readBody(req)).blocked;
      if (d.blocked) for (const [h, id] of Object.entries(db.sessions)) if (id === d.id) delete db.sessions[h];
      save(); return send(res, 200, { ok: true });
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
  const sec = /^\/(driver|admin)(\/.*)?$/.exec(p);
  if (sec && !sec[2]) { res.writeHead(301, { Location: '/' + sec[1] + '/' }); return res.end(); }
  const dir = sec ? sec[1] : 'passenger';
  let rel = sec ? sec[2].slice(1) : p.slice(1);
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
    const bad = /JSON|большой/.test(e.message);
    if (!res.headersSent) fail(res, bad ? 400 : 500, bad ? e.message : 'Ошибка сервера');
    if (!bad) console.error(e);
  }
});

(async () => {
  store = makeStore();
  if (store.init) await store.init();
  const loaded = await store.load();
  if (loaded) Object.assign(db, loaded);
  db.tgCodes = db.tgCodes || {};
  console.log('Хранилище: ' + store.kind + (bot.enabled ? ', Telegram-бот включён' : '') + (ADMIN_TOKEN ? ', панель диспетчера включена' : ''));
  bot.start();
  server.listen(PORT, () => console.log('Жол такси: http://localhost:' + PORT + '  (водители: /driver/, диспетчер: /admin/)'));
})().catch(e => { console.error('Не удалось запустить сервер:', e.message); process.exit(1); });
