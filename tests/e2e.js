'use strict';
// Сквозная проверка сервера: поднимает его на свободном порту и прогоняет заказ от начала до конца.
const { spawn } = require('child_process'), assert = require('assert'), os = require('os'), path = require('path'), fs = require('fs');
const PORT = 3100 + Math.floor(Math.random() * 500), BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'zhol-test-' + process.pid + '.json');
for (const f of [DATA, DATA + '.tmp']) try { fs.unlinkSync(f); } catch (e) { }
const srv = spawn('node', [path.join(__dirname, '..', 'server', 'server.js')], { env: Object.assign({}, process.env, { PORT, DATA_FILE: DATA, DRIVER_INVITE: 'kod' }), stdio: 'inherit' });

async function call(method, p, body, token) {
  const r = await fetch(BASE + p, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}), body: body ? JSON.stringify(body) : undefined });
  return { code: r.status, json: await r.json().catch(() => ({})) };
}
const A = { lat: 49.4667, lng: 57.4167, address: 'ул. Тестовая, 1' }, B = { lat: 49.4720, lng: 57.4300, address: 'ул. Тестовая, 20' };
const order = (extra) => Object.assign({ phone: '+7 701 111 22 33', tariff: 0, dist: 1.2, dur: 5, from: A, to: B }, extra);

(async () => {
  for (let i = 0; i < 40; i++) { try { await fetch(BASE + '/api/status'); break; } catch (e) { await new Promise(r => setTimeout(r, 100)); } }
  let r;

  // проверки входа
  assert.strictEqual((await call('POST', '/api/orders', order({ phone: 'abc' }))).code, 400, 'плохой телефон');
  assert.strictEqual((await call('POST', '/api/orders', order({ from: { lat: 55.75, lng: 37.6 } }))).code, 400, 'точка вне района');
  assert.strictEqual((await call('POST', '/api/orders', order({ tariff: 5 }))).code, 400, 'плохой тариф');
  assert.strictEqual((await call('GET', '/api/driver/state')).code, 401, 'без входа нельзя');

  // регистрация водителя
  const reg = { phone: '+7 702 555 00 11', pin: '1234', name: 'Ерлан', car: 'Toyota Camry', plate: '123abc04' };
  assert.strictEqual((await call('POST', '/api/drivers/register', reg)).code, 403, 'нужен код приглашения');
  r = await call('POST', '/api/drivers/register', Object.assign({ invite: 'kod' }, reg));
  assert.strictEqual(r.code, 201); const tok = r.json.token;
  assert.strictEqual((await call('POST', '/api/drivers/register', Object.assign({ invite: 'kod' }, reg))).code, 409, 'дубль телефона');
  assert.strictEqual((await call('POST', '/api/drivers/login', { phone: reg.phone, pin: '9999' })).code, 401, 'неверный PIN');
  r = await call('POST', '/api/drivers/login', { phone: '87025550011'.replace(/^8/, '+7'), pin: '1234' });
  assert.strictEqual(r.code, 200, 'вход по тому же номеру в другом написании');

  // заказ пассажира: цену считает сервер
  r = await call('POST', '/api/orders', order({ price: 1 }));
  assert.strictEqual(r.code, 201); const id = r.json.id;
  assert.ok(r.json.price >= 500, 'цена с сервера, а не от клиента');
  assert.strictEqual(r.json.status, 'searching');
  assert.strictEqual((await call('POST', '/api/orders', order())).code, 409, 'второй активный заказ');

  // водитель видит заказ без телефона пассажира
  r = await call('GET', '/api/driver/state', null, tok);
  assert.strictEqual(r.json.orders.length, 1); assert.strictEqual(r.json.orders[0].phone, undefined);

  // принять, двинуть по статусам
  r = await call('POST', `/api/driver/orders/${id}/accept`, {}, tok);
  assert.strictEqual(r.code, 200); assert.strictEqual(r.json.phone, '+7 701 111 22 33');
  assert.strictEqual((await call('POST', `/api/driver/orders/${id}/status`, { status: 'riding' }, tok)).code, 409, 'нельзя пропускать статус');
  await call('POST', '/api/driver/location', { lat: 49.468, lng: 57.418 }, tok);
  r = await call('GET', '/api/orders/' + id);
  assert.strictEqual(r.json.status, 'accepted'); assert.strictEqual(r.json.driver.name, 'Ерлан');
  assert.strictEqual(r.json.driver.plate, '123ABC04'); assert.ok(r.json.driver.loc, 'пассажир видит машину');
  for (const s of ['arrived', 'riding', 'done']) assert.strictEqual((await call('POST', `/api/driver/orders/${id}/status`, { status: s }, tok)).code, 200, s);
  assert.strictEqual((await call('GET', '/api/orders/' + id)).json.status, 'done');
  assert.strictEqual((await call('POST', `/api/orders/${id}/cancel`, {})).code, 409, 'завершённый не отменить');

  // отмена пассажиром и отказ водителя
  r = await call('POST', '/api/orders', order()); const id2 = r.json.id;
  assert.strictEqual((await call('POST', `/api/orders/${id2}/cancel`, {})).json.status, 'cancelled');
  assert.strictEqual((await call('POST', `/api/driver/orders/${id2}/accept`, {}, tok)).code, 409, 'отменённый не принять');
  r = await call('POST', '/api/orders', order()); const id3 = r.json.id;
  await call('POST', `/api/driver/orders/${id3}/accept`, {}, tok);
  await call('POST', `/api/driver/orders/${id3}/release`, {}, tok);
  assert.strictEqual((await call('GET', '/api/orders/' + id3)).json.status, 'searching', 'после отказа заказ снова в поиске');

  // оценка поездки, статистика водителя, повышение цены
  assert.strictEqual((await call('POST', `/api/orders/${id3}/rate`, { stars: 5 })).code, 409, 'оценить можно только завершённую');
  assert.strictEqual((await call('POST', `/api/orders/${id}/rate`, { stars: 9 })).code, 400, 'оценка от 1 до 5');
  assert.strictEqual((await call('POST', `/api/orders/${id}/rate`, { stars: 4 })).code, 200);
  assert.strictEqual((await call('POST', `/api/orders/${id}/rate`, { stars: 5 })).code, 409, 'второй раз нельзя');
  r = await call('GET', '/api/driver/state', null, tok);
  assert.strictEqual(r.json.me.stats.today.count, 1); assert.ok(r.json.me.stats.today.sum >= 500, 'заработок за сегодня');
  assert.deepStrictEqual(r.json.me.stats.rating, { avg: 4, count: 1 });
  const base = (await call('GET', '/api/orders/' + id3)).json.price;
  r = await call('POST', `/api/orders/${id3}/raise`, { add: 100 });
  assert.strictEqual(r.code, 200); assert.strictEqual(r.json.price, base + 100); assert.strictEqual(r.json.bonus, 100);
  assert.strictEqual((await call('POST', `/api/orders/${id3}/raise`, { add: 30 })).code, 400, 'шаг 50');
  assert.strictEqual((await call('POST', `/api/orders/${id3}/raise`, { add: 500 })).code, 409, 'потолок повышения');
  assert.strictEqual((await call('GET', '/api/driver/state', null, tok)).json.orders[0].price, base + 100, 'водитель видит новую цену');
  await call('POST', `/api/driver/orders/${id3}/accept`, {}, tok);
  assert.strictEqual((await call('POST', `/api/orders/${id3}/raise`, { add: 50 })).code, 409, 'после принятия цену не поднять');
  assert.strictEqual((await call('GET', '/api/orders/' + id3)).json.driver.rating.avg, 4, 'пассажир видит оценку водителя');

  // статика
  r = await fetch(BASE + '/'); assert.strictEqual(r.status, 200);
  r = await fetch(BASE + '/driver/'); assert.strictEqual(r.status, 200);
  r = await fetch(BASE + '/passenger/config.js'); assert.strictEqual(r.status, 404, 'config.js напрямую не отдаётся');
  r = await fetch(BASE + '/..%2fserver%2fserver.js'); assert.notStrictEqual(r.status, 200, 'выход за папку запрещён');

  console.log('Все проверки пройдены');
})().catch(e => { console.error('ПРОВАЛ:', e.message); process.exitCode = 1; }).finally(async () => { await new Promise(r => { srv.on('exit', r); srv.kill(); }); for (const f of [DATA, DATA + '.tmp']) try { fs.unlinkSync(f); } catch (e) { } });
