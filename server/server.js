'use strict';
// Сервер такси: node server/server.js
// Зависимости нужны только для PostgreSQL (pg). Без DATABASE_URL работает на одном файле.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { fileStore, pgStore } = require('./storage');
const { createPush } = require('./push');

const PORT = +process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, '..', 'data.json');
const INVITE = process.env.DRIVER_INVITE || '';              // код приглашения для водителей (если задан)
const ORDERS_PER_MIN = +process.env.ORDERS_PER_MIN || 10;
const APP_OPEN_MS = +process.env.APP_OPEN_MS || 10000;         // водитель опрашивал сервер недавно: приложение открыто, push не нужен
const REGS_PER_10MIN = +process.env.REGS_PER_10MIN || 5;      // лимит регистраций водителей с одного адреса     // лимит заказов с одного адреса в минуту
// Автоматика вместо диспетчера (значения можно менять переменными окружения, в тестах они сокращены)
const T_SILENT = +process.env.T_SILENT_MS || 5 * 60000;        // водитель с заказом молчит дольше: заказ возвращается в поиск
const T_WAIT = +process.env.T_WAIT_MS || 15 * 60000;           // водитель ждёт пассажира дольше: заказ отменяется
const T_RIDE_SILENT = +process.env.T_RIDE_SILENT_MS || 60 * 60000; // водитель в поездке пропал: поездка закрывается
const SWEEP_MS = +process.env.SWEEP_MS || 30000;               // как часто проверять зависшие заказы
const MIN_RATED = 10, MIN_AVG = 3.5, FREEZE_DAYS = 7;          // заморозка водителя по оценкам
const TRUST_PROXY = process.env.TRUST_PROXY === '1';          // брать IP из X-Forwarded-For (за прокси хостинга)
const TZ = +(process.env.TZ_OFFSET_HOURS || 5);              // часовой пояс для «сегодня» (Актобе: +5)
const CITY = { lat: 49.4667, lng: 57.4167, radiusKm: 150 };
const TARIFFS = [{ n: 'Эконом', b: 350, k: 110, min: 500 }, { n: 'Комфорт', b: 450, k: 150, min: 650 }];
const envNum = (v, d) => (v === undefined || v === '' || !isFinite(+v) ? d : +v);
// Ночной тариф: с NIGHT_FROM до NIGHT_TO часов (по местному времени) цена умножается на NIGHT_K. NIGHT_K=1 выключает.
const NIGHT = { from: envNum(process.env.NIGHT_FROM, 23), to: envNum(process.env.NIGHT_TO, 6), k: envNum(process.env.NIGHT_K, 1.2) };
const ACTIVE = ['searching', 'accepted', 'arrived', 'riding'];
const DRIVER_ACTIVE = ['accepted', 'arrived', 'riding'];

/* ---------- хранилище: данные в памяти, снимок в файл или PostgreSQL ---------- */
const db = { orders: {}, drivers: {}, sessions: {} };
let store, dirty = false, saving = false;
function makeStore() {
  const url = process.env.DATABASE_URL;
  if (!url) return fileStore(DATA_FILE);
  const { Pool } = require('pg');
  const local = /localhost|127\.0\.0\.1/.test(url) || process.env.PGSSL === '0';
  return pgStore(new Pool({ connectionString: url, ssl: local ? false : { rejectUnauthorized: false } }));
}
const save = () => { dirty = true; };
const push = createPush({ db, save });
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
function isNight() {
  if (NIGHT.k === 1 || NIGHT.from === NIGHT.to) return false;
  const h = new Date(Date.now() + TZ * 3600000).getUTCHours();
  return NIGHT.from < NIGHT.to ? h >= NIGHT.from && h < NIGHT.to : h >= NIGHT.from || h < NIGHT.to;
}
const price = (km, t) => Math.max(TARIFFS[t].min, Math.round((TARIFFS[t].b + km * TARIFFS[t].k) * (isNight() ? NIGHT.k : 1) / 50) * 50);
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
const frozen = d => !!(d.frozenUntil && d.frozenUntil > Date.now());
const dayStart = () => { const n = Date.now() + TZ * 3600000; return n - (n % 86400000) - TZ * 3600000; };

/* ---------- представления ---------- */
const driverLoc = d => (d.loc && Date.now() - d.loc.t < 60000 ? { lat: d.loc.lat, lng: d.loc.lng } : null);
const forPassenger = o => {
  const d = o.driverId && db.drivers[o.driverId];
  return {
    id: o.id, status: o.status, price: o.price, dist: o.dist, dur: o.dur, tariff: o.tariff, from: o.from, to: o.to, bonus: o.bonus || 0, rated: o.rating || 0, pay: o.pay || 'cash', note: o.note || '', share: o.share,
    driver: d ? { name: d.name, car: d.car, plate: d.plate, phone: d.phone, loc: driverLoc(d), rating: ratingOf(d) } : null
  };
};
const forDriverList = o => ({ id: o.id, price: o.price, dist: o.dist, dur: o.dur, tariff: o.tariff, from: o.from, to: o.to, created: o.created });
const forDriverActive = o => Object.assign(forDriverList(o), { status: o.status, phone: o.phone, note: o.note || '', pay: o.pay || 'cash' });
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
const driversOnline = () => Object.values(db.drivers).filter(d => d.seen && Date.now() - d.seen < 30000 && !frozen(d)).length;

/* ---------- push-уведомления ---------- */
async function notify(holder, payload) {
  for (const sub of [...(holder.pushSubs || [])]) {
    try {
      if (await push.send(sub, payload) === 'gone') { holder.pushSubs = holder.pushSubs.filter(x => x.endpoint !== sub.endpoint); save(); }
    } catch (e) { console.error('push:', e.message); }
  }
}
function notifyDrivers(o, exceptId) {
  const now = Date.now();
  for (const d of Object.values(db.drivers)) {
    if (d.id === exceptId || !(d.pushSubs && d.pushSubs.length) || !d.wantsOrders || frozen(d) || activeOf(d)) continue;
    if (!d.seen || now - d.seen > 10 * 3600000 || now - d.seen < APP_OPEN_MS) continue;
    notify(d, { title: 'Новый заказ · ' + o.price + ' ₸', body: (o.from.address || 'Точка отправления') + ' → ' + (o.to.address || 'Точка назначения') + ' · ' + o.dist.toFixed(1) + ' км', tag: 'order-' + o.id, url: '/driver/' });
  }
}
const tellPassenger = (o, title, body) => { if (o.pushSubs && o.pushSubs.length) notify(o, { title, body, tag: 'trip-' + o.id, url: '/' }); };

/* ---------- действия над заказами (общие для всех действий водителя и пассажира) ---------- */
function acceptOrder(d, o) {
  if (frozen(d)) return { code: 403, error: 'Аккаунт заморожен' };
  if (activeOf(d)) return { code: 409, error: 'Сначала завершите текущий заказ' };
  if (o.status !== 'searching') return { code: 409, error: 'Заказ уже занят или отменён' };
  o.status = 'accepted'; o.driverId = d.id; o.updated = Date.now(); save();
  tellPassenger(o, 'Водитель найден', d.name + ', ' + d.car + ', номер ' + d.plate);
  return { order: o };
}
function advanceOrder(d, o, to) {
  if (o.driverId !== d.id) return { code: 403, error: 'Это не ваш заказ' };
  const next = { accepted: 'arrived', arrived: 'riding', riding: 'done' }[o.status];
  if (!next || to !== next) return { code: 409, error: 'Неверный порядок статусов' };
  o.status = next; o.updated = Date.now(); save();
  if (next === 'arrived') tellPassenger(o, 'Водитель на месте', 'Выходите, вас ждёт ' + d.car + ', номер ' + d.plate);
  return { order: o };
}
function releaseOrder(d, o) {
  if (o.driverId !== d.id) return { code: 403, error: 'Это не ваш заказ' };
  if (!['accepted', 'arrived'].includes(o.status)) return { code: 409, error: 'Отказаться уже нельзя' };
  o.status = 'searching'; o.driverId = null; save();
  notifyDrivers(o, d.id);
  return { order: o };
}
function cancelOrder(o) {
  const dr = o.driverId && db.drivers[o.driverId];
  o.status = 'cancelled'; o.updated = Date.now(); save();
  if (dr) notify(dr, { title: 'Пассажир отменил заказ', body: (o.from.address || 'Точка отправления') + ' → ' + (o.to.address || 'Точка назначения'), tag: 'order-' + o.id, url: '/driver/' });
  return { order: o };
}
/* ---------- автоматика вместо диспетчера ---------- */
const silentFor = d => Date.now() - Math.max(d.ping || 0, d.seen || 0, (d.loc && d.loc.t) || 0);
function freezeIfBad(d) {      // после MIN_RATED новых оценок со средней ниже MIN_AVG водитель замораживается на неделю
  const rated = Object.values(db.orders).filter(o => o.driverId === d.id && o.rating && (o.ratedAt || 0) > (d.freezeAt || 0))
    .sort((a, b) => b.ratedAt - a.ratedAt).slice(0, MIN_RATED);
  if (rated.length < MIN_RATED || rated.reduce((x, o) => x + o.rating, 0) / rated.length >= MIN_AVG) return;
  d.frozenUntil = Date.now() + FREEZE_DAYS * 86400000; d.freezeAt = Date.now();
  for (const [h, id] of Object.entries(db.sessions)) if (id === d.id) delete db.sessions[h];
  save();
}
function sweep() {
  const now = Date.now();
  for (const o of Object.values(db.orders)) {
    const age = now - o.created, d = o.driverId && db.drivers[o.driverId];
    if (o.status === 'searching' && age > 15 * 60000) { o.status = 'expired'; save(); tellPassenger(o, 'Водитель не найден', 'Попробуйте заказать ещё раз или добавьте к цене.'); }
    else if ((o.status === 'accepted' || o.status === 'arrived') && (!d || silentFor(d) > T_SILENT)) {
      if ((o.reassigned || 0) >= 2) { o.status = 'expired'; tellPassenger(o, 'Водитель не найден', 'Заказ не удалось выполнить, закажите ещё раз.'); }
      else { o.status = 'searching'; o.driverId = null; o.reassigned = (o.reassigned || 0) + 1; tellPassenger(o, 'Водитель не отвечает', 'Ищем другого водителя.'); notifyDrivers(o, d && d.id); }
      o.updated = now; save();
    }
    else if (o.status === 'arrived' && now - (o.updated || o.created) > T_WAIT) { o.status = 'cancelled'; o.updated = now; save(); tellPassenger(o, 'Заказ отменён', 'Водитель ждал слишком долго.'); }
    else if (o.status === 'riding' && (!d || silentFor(d) > T_RIDE_SILENT)) { o.status = 'done'; o.updated = now; save(); }
    else if (ACTIVE.includes(o.status) && age > 6 * 3600000) { o.status = 'expired'; save(); }
    else if (!ACTIVE.includes(o.status) && age > 30 * 86400000) { delete db.orders[o.id]; save(); }
  }
}
setInterval(sweep, SWEEP_MS).unref();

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
  if (!d || frozen(d)) return null;
  d.ping = Date.now();
  return d;
}
const issueToken = d => { const token = crypto.randomBytes(24).toString('hex'); db.sessions[sha(token)] = d.id; save(); return token; };

async function api(req, res, p, q) {
  const ip = ipOf(req), M = req.method;
  let m;

  if (M === 'GET' && p === '/api/info') return send(res, 200, { inviteRequired: !!INVITE });
  if (M === 'GET' && p === '/api/push/key') return send(res, 200, { key: push.publicKey() });
  if (M === 'GET' && p === '/api/tariffs') return send(res, 200, { tariffs: TARIFFS, night: { active: isNight(), k: NIGHT.k, from: NIGHT.from, to: NIGHT.to } });
  if (M === 'GET' && (m = /^\/api\/track\/([a-f0-9]{16})$/.exec(p))) {      // ссылка «следить за поездкой» для близких, без телефонов
    if (limited('track:' + ip, 120, 60000)) return fail(res, 429, 'Слишком часто');
    const o = Object.values(db.orders).find(x => x.share === m[1]);
    if (!o || (!ACTIVE.includes(o.status) && Date.now() - (o.updated || o.created) > 30 * 60000)) return fail(res, 404, 'Поездка не найдена');
    const d = o.driverId && db.drivers[o.driverId];
    const shown = d && DRIVER_ACTIVE.includes(o.status);
    return send(res, 200, { status: o.status, from: o.from, to: o.to, driver: shown ? { name: d.name, car: d.car, plate: d.plate, loc: driverLoc(d) } : null });
  }
  if (M === 'GET' && p === '/api/status') return send(res, 200, { driversOnline: driversOnline() });

  /* --- пассажир --- */
  if (M === 'POST' && p === '/api/orders') {
    if (limited('ord:' + ip, ORDERS_PER_MIN, 60000)) return fail(res, 429, 'Слишком много заказов, подождите минуту');
    const b = await readBody(req);
    const phone = str(b.phone, 20);
    if (!PHONE.test(phone)) return fail(res, 400, 'Укажите телефон');
    const t = b.tariff;
    if (t !== 0 && t !== 1) return fail(res, 400, 'Неверный тариф');
    const pay = b.pay === undefined || b.pay === 'cash' ? 'cash' : b.pay === 'transfer' ? 'transfer' : null;
    if (!pay) return fail(res, 400, 'Неверный способ оплаты');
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
      status: 'searching', driverId: null, created: Date.now(),
      pay, note: str(b.note, 140), share: crypto.randomBytes(8).toString('hex')
    };
    db.orders[o.id] = o; save();
    notifyDrivers(o);
    return send(res, 201, Object.assign(forPassenger(o), { driversOnline: driversOnline() }));
  }
  if ((m = /^\/api\/orders\/([a-f0-9]{24})(?:\/(cancel|rate|raise|push))?$/.exec(p))) {
    const o = db.orders[m[1]];
    if (!o) return fail(res, 404, 'Заказ не найден');
    if (M === 'GET' && !m[2]) return send(res, 200, forPassenger(o));
    if (M === 'POST' && m[2] === 'cancel') {
      if (!['searching', 'accepted', 'arrived'].includes(o.status)) return fail(res, 409, 'Заказ уже нельзя отменить');
      cancelOrder(o); return send(res, 200, forPassenger(o));
    }
    if (M === 'POST' && m[2] === 'push') {
      if (limited('push:' + ip, 30, 60000)) return fail(res, 429, 'Слишком часто');
      const sub = push.clean((await readBody(req)).subscription);
      if (!sub) return fail(res, 400, 'Неверная подписка на уведомления');
      o.pushSubs = [sub]; save(); return send(res, 200, { ok: true });
    }
    if (M === 'POST' && m[2] === 'rate') {
      const b = await readBody(req);
      if (!Number.isInteger(b.stars) || b.stars < 1 || b.stars > 5) return fail(res, 400, 'Оценка от 1 до 5');
      if (o.status !== 'done') return fail(res, 409, 'Оценить можно только завершённую поездку');
      if (o.rating) return fail(res, 409, 'Вы уже оценили эту поездку');
      o.rating = b.stars; o.ratedAt = Date.now(); save();
      if (o.driverId && db.drivers[o.driverId]) freezeIfBad(db.drivers[o.driverId]);
      return send(res, 200, forPassenger(o));
    }
    if (M === 'POST' && m[2] === 'raise') {
      const b = await readBody(req);
      if (!Number.isInteger(b.add) || b.add < 50 || b.add > 500 || b.add % 50) return fail(res, 400, 'Повысить можно на 50, 100 и так далее до 500 ₸');
      if (o.status !== 'searching') return fail(res, 409, 'Цену можно повысить, пока ищется водитель');
      if (limited('raise:' + o.id, 10, 600000)) return fail(res, 429, 'Слишком часто');
      if ((o.bonus || 0) + b.add > 500) return fail(res, 409, 'Больше 500 ₸ добавить нельзя');
      o.bonus = (o.bonus || 0) + b.add; o.price += b.add; save();
      return send(res, 200, forPassenger(o));
    }
  }

  /* --- водитель: вход --- */
  if (M === 'POST' && p === '/api/drivers/register') {
    if (limited('reg:' + ip, REGS_PER_10MIN, 600000)) return fail(res, 429, 'Слишком много попыток');
    const b = await readBody(req);
    if (INVITE && b.invite !== INVITE) return fail(res, 403, 'Неверный код приглашения');
    const phone = str(b.phone, 20), name = str(b.name, 40), car = str(b.car, 60), plate = str(b.plate, 15).toUpperCase(), pin = str(b.pin, 8);
    if (!PHONE.test(phone) || !name || !car || !plate) return fail(res, 400, 'Заполните все поля');
    if (!/^\d{4,6}$/.test(pin)) return fail(res, 400, 'PIN: от 4 до 6 цифр');
    const pn = normPhone(phone);
    if (Object.values(db.drivers).some(d => d.phoneN === pn)) return fail(res, 409, 'Этот телефон уже зарегистрирован');
    const salt = crypto.randomBytes(16).toString('hex');
    const d = { id: rid(), name, phone, phoneN: pn, car, plate, salt, pin: hashPin(pin, salt), loc: null, seen: 0, ping: 0, frozenUntil: 0, freezeAt: 0 };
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
    if (frozen(d)) return fail(res, 403, 'Аккаунт заморожен до ' + new Date(d.frozenUntil).toLocaleDateString('ru-RU') + ' из-за низких оценок пассажиров');
    return send(res, 200, { token: issueToken(d), name: d.name });
  }

  /* --- водитель: работа --- */
  if (p.startsWith('/api/driver/')) {
    const d = authDriver(req);
    if (!d) return fail(res, 401, 'Нужно войти');

    if (M === 'GET' && p === '/api/driver/state') {
      if (q.get('online') === '1') { d.seen = Date.now(); d.wantsOrders = true; } else if (q.get('online') === '0') d.wantsOrders = false;
      const a = activeOf(d);
      const orders = Object.values(db.orders).filter(o => o.status === 'searching').sort((x, y) => x.created - y.created).slice(0, 20).map(forDriverList);
      return send(res, 200, {
        me: { name: d.name, car: d.car, plate: d.plate, phone: d.phone, stats: statsOf(d) },
        active: a ? forDriverActive(a) : null, orders: a ? [] : orders
      });
    }
    if (M === 'GET' && p === '/api/driver/trips') {
      const trips = Object.values(db.orders).filter(o => o.driverId === d.id && o.status === 'done')
        .sort((a, b) => (b.updated || b.created) - (a.updated || a.created)).slice(0, 30)
        .map(o => ({ id: o.id, at: o.updated || o.created, price: o.price, dist: o.dist, from: o.from.address, to: o.to.address, rating: o.rating || 0 }));
      return send(res, 200, { trips });
    }
    if (M === 'POST' && p === '/api/driver/location') {
      const b = await readBody(req);
      if (!num(b.lat, -90, 90) || !num(b.lng, -180, 180)) return fail(res, 400, 'Неверные координаты');
      d.loc = { lat: b.lat, lng: b.lng, t: Date.now() };
      return send(res, 200, { ok: true });
    }
    if (M === 'POST' && p === '/api/driver/push') {
      if (limited('push:' + ip, 30, 60000)) return fail(res, 429, 'Слишком часто');
      const sub = push.clean((await readBody(req)).subscription);
      if (!sub) return fail(res, 400, 'Неверная подписка на уведомления');
      d.pushSubs = [sub, ...(d.pushSubs || []).filter(x => x.endpoint !== sub.endpoint)].slice(0, 3); save();
      return send(res, 200, { ok: true });
    }
    if (M === 'POST' && p === '/api/driver/logout') {
      for (const [h, id] of Object.entries(db.sessions)) if (id === d.id) delete db.sessions[h];
      d.wantsOrders = false; d.pushSubs = [];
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

  return fail(res, 404, 'Не найдено');
}

/* ---------- статика ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon' };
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
    const k = process.env.YANDEX_API_KEY, g = process.env.YANDEX_GEO_KEY, sp = process.env.SUPPORT_PHONE || '';
    let js = (k || g) ? 'window.CONFIG=' + JSON.stringify({ API_KEY: k || '', GEO_KEY: g || '' }) + ';' : '';
    if (!js) { const f = path.join(ROOT, 'passenger', 'config.js'); js = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : 'window.CONFIG={};'; }
    if (sp) js += '\nwindow.CONFIG=window.CONFIG||{};window.CONFIG.SUPPORT_PHONE=' + JSON.stringify(sp) + ';';
    res.writeHead(200, { 'Content-Type': MIME['.js'], 'Cache-Control': 'no-store' });
    return res.end(js);
  }
  if (/^\/t\/[a-f0-9]{16}$/.test(p)) return serveFile(res, path.join(ROOT, 'passenger', 'track.html'));
  const sec = /^\/(driver)(\/.*)?$/.exec(p);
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
  console.log('Хранилище: ' + store.kind);
  server.listen(PORT, () => console.log('Жол такси: http://localhost:' + PORT + '  (водители: /driver/)'));
})().catch(e => { console.error('Не удалось запустить сервер:', e.message); process.exit(1); });
