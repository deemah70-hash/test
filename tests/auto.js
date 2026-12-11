'use strict';
// Автоматика вместо диспетчера: возврат зависших заказов, отмена ожидания, закрытие брошенной поездки, заморозка по оценкам.
// Таймауты сервера сокращены переменными окружения, поэтому проверка занимает несколько секунд.
const { spawn } = require('child_process'), assert = require('assert'), os = require('os'), path = require('path'), fs = require('fs');
const PORT = 3600 + Math.floor(Math.random() * 300), BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'zhol-auto-' + process.pid + '.json');
for (const f of [DATA, DATA + '.tmp']) try { fs.unlinkSync(f); } catch (e) { }
const srv = spawn('node', [path.join(__dirname, '..', 'server', 'server.js')], {
  env: Object.assign({}, process.env, { PORT, DATA_FILE: DATA, ORDERS_PER_MIN: '500', REGS_PER_10MIN: '50', SWEEP_MS: '150', T_SILENT_MS: '1500', T_WAIT_MS: '1500', T_RIDE_SILENT_MS: '1500' }), stdio: 'inherit'
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function call(method, p, body, token) {
  const r = await fetch(BASE + p, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}), body: body ? JSON.stringify(body) : undefined });
  return { code: r.status, json: await r.json().catch(() => ({})) };
}
const trip = phone => ({ phone, tariff: 0, dist: 1.5, dur: 6, from: { lat: 49.4667, lng: 57.4167, address: 'А' }, to: { lat: 49.472, lng: 57.43, address: 'Б' } });
const reg = async (n) => (await call('POST', '/api/drivers/register', { phone: '+7701000000' + n, pin: '1234', name: 'Водитель ' + n, car: 'Camry', plate: 'A' + n })).json.token;
const status = async id => (await call('GET', '/api/orders/' + id)).json.status;
async function waitStatus(id, want, ms = 5000) { for (let t = 0; t < ms; t += 100) { if (await status(id) === want) return; await sleep(100); } throw new Error(`заказ не стал «${want}», а «${await status(id)}»`); }
const newOrder = async (phone, tok, upTo) => {
  const id = (await call('POST', '/api/orders', trip(phone))).json.id;
  await call('POST', `/api/driver/orders/${id}/accept`, {}, tok);
  for (const s of ['arrived', 'riding', 'done'].slice(0, upTo)) await call('POST', `/api/driver/orders/${id}/status`, { status: s }, tok);
  return id;
};

(async () => {
  try {
    for (let i = 0; i < 40; i++) { try { await fetch(BASE + '/api/status'); break; } catch (e) { await sleep(100); } }

    // нет диспетчера и не нужен код приглашения
    assert.strictEqual((await call('GET', '/api/admin/overview')).code, 404);
    assert.strictEqual((await fetch(BASE + '/admin/')).status, 404);
    assert.strictEqual((await call('GET', '/api/info')).json.inviteRequired, false, 'регистрация открыта');
    const t1 = await reg('01'), t2 = await reg('02'), t3 = await reg('03'), t4 = await reg('04');
    assert.ok(t1 && t2 && t3 && t4, 'водители зарегистрировались без кода');

    // 1. водитель принял заказ и пропал: заказ сам возвращается в поиск
    const idA = await newOrder('+77010001001', t1, 0);
    assert.strictEqual(await status(idA), 'accepted');
    // 2. водитель приехал и не выходит на связь: тоже в поиск; другой водитель может забрать
    // 3. водитель ждёт на месте, но сам на связи (опрашивает сервер): через время заказ отменяется
    const idB = await newOrder('+77010001002', t2, 1);
    // 4. поездка началась, водитель пропал: поездка закрывается
    const idC = await newOrder('+77010001003', t3, 2);
    assert.strictEqual(await status(idC), 'riding');

    const keepAlive = (async () => { for (let i = 0; i < 18; i++) { await call('GET', '/api/driver/state', null, t2); await sleep(150); } })();   // t2 «на связи»
    await waitStatus(idA, 'searching');
    assert.strictEqual((await call('GET', '/api/driver/state', null, t1)).json.active, null, 'у молчавшего заказ забран');
    await waitStatus(idC, 'done');
    await keepAlive;
    await waitStatus(idB, 'cancelled');                       // водитель на связи, пассажир не вышел

    // забранный заказ может принять другой водитель
    { const rr = await call('POST', `/api/driver/orders/${idA}/accept`, {}, t4); assert.strictEqual(rr.code, 200, 'новый водитель принял брошенный заказ: ' + rr.json.error); }
    await call('POST', `/api/orders/${idA}/cancel`, {});

    // 5. после трёх обрывов заказ не гоняется по кругу, а истекает
    const idD = (await call('POST', '/api/orders', trip('+77010001004'))).json.id;
    for (let k = 0; k < 3; k++) { await call('POST', `/api/driver/orders/${idD}/accept`, {}, t4); await sleep(1900); }
    assert.strictEqual(await status(idD), 'expired', 'после трёх обрывов заказ истекает');

    // 6. водитель с плохими оценками замораживается сам
    const bad = await reg('05'), good = await reg('06');
    for (let i = 0; i < 10; i++) {
      const a = await newOrder('+77010002' + String(i).padStart(3, '0'), bad, 3), b = await newOrder('+77010003' + String(i).padStart(3, '0'), good, 3);
      for (const [oid, stars] of [[a, 3], [b, 5]]) { const rr = await call('POST', `/api/orders/${oid}/rate`, { stars }); assert.strictEqual(rr.code, 200, `оценка ${i}: ${rr.json.error} (статус ${await status(oid)})`); }
      if (i < 9) assert.strictEqual((await call('GET', '/api/driver/state', null, bad)).code, 200, 'до десятой оценки работает');
    }
    assert.strictEqual((await call('GET', '/api/driver/state', null, bad)).code, 401, 'замороженного выбросило');
    r = await call('POST', '/api/drivers/login', { phone: '+770100000005', pin: '1234' });
    assert.strictEqual(r.code, 403); assert.ok(/заморожен/.test(r.json.error), 'сообщение о заморозке');
    assert.strictEqual((await call('GET', '/api/driver/state', null, good)).code, 200, 'хороший водитель работает');
    console.log('Автоматика: проверки пройдены');
  } catch (e) { console.error('ПРОВАЛ:', e.message); process.exitCode = 1; }
  finally { await new Promise(r => { srv.on('exit', r); srv.kill(); }); for (const f of [DATA, DATA + '.tmp']) try { fs.unlinkSync(f); } catch (e) { } process.exit(process.exitCode || 0); }
})();
let r;
