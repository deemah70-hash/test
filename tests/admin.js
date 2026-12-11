'use strict';
// Панель диспетчера: назначение, отмена, блокировка и сводка.
const { spawn } = require('child_process'), assert = require('assert'), os = require('os'), path = require('path'), fs = require('fs');
const PORT = 3600 + Math.floor(Math.random() * 300), BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'zhol-admin-' + process.pid + '.json');
for (const f of [DATA, DATA + '.tmp']) try { fs.unlinkSync(f); } catch (e) { }
const srv = spawn('node', [path.join(__dirname, '..', 'server', 'server.js')], { env: Object.assign({}, process.env, { PORT, DATA_FILE: DATA, ADMIN_TOKEN: 'adm' }), stdio: 'inherit' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function call(method, p, body, token) {
  const r = await fetch(BASE + p, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}), body: body ? JSON.stringify(body) : undefined });
  return { code: r.status, json: await r.json().catch(() => ({})) };
}
const trip = phone => ({ phone, tariff: 0, dist: 1.5, dur: 6, from: { lat: 49.4667, lng: 57.4167, address: 'Улица А' }, to: { lat: 49.472, lng: 57.43, address: 'Улица Б' } });

(async () => {
  try {
    for (let i = 0; i < 40; i++) { try { await fetch(BASE + '/api/status'); break; } catch (e) { await sleep(100); } }
    const mk = async (phone, name) => (await call('POST', '/api/drivers/register', { phone, pin: '1234', name, car: 'Camry', plate: 'A1' })).json.token;
    const t1 = await mk('+77011110001', 'Ерлан'), t2 = await mk('+77011110002', 'Марат');

    assert.strictEqual((await call('GET', '/api/admin/overview')).code, 401, 'без токена нельзя');
    assert.strictEqual((await call('GET', '/api/admin/overview', null, 'wrong')).code, 401, 'чужой токен');
    let r = await call('GET', '/api/admin/overview', null, 'adm');
    assert.strictEqual(r.code, 200); assert.strictEqual(r.json.stats.driversTotal, 2);
    const d1 = r.json.drivers.find(d => d.name === 'Ерлан'), d2 = r.json.drivers.find(d => d.name === 'Марат');

    // назначение и переназначение
    const o = (await call('POST', '/api/orders', trip('+7 701 999 88 77'))).json;
    assert.strictEqual((await call('GET', '/api/admin/overview', null, 'adm')).json.active.length, 1);
    assert.strictEqual((await call('POST', `/api/admin/orders/${o.id}/assign`, { driverId: d2.id }, 'adm')).code, 200);
    assert.strictEqual((await call('GET', '/api/driver/state', null, t2)).json.active.id, o.id, 'у назначенного появился заказ');
    assert.strictEqual((await call('POST', `/api/admin/orders/${o.id}/assign`, { driverId: d1.id }, 'adm')).code, 200, 'переназначение');
    assert.strictEqual((await call('GET', '/api/driver/state', null, t2)).json.active, null, 'у прежнего заказа больше нет');
    assert.strictEqual((await call('GET', '/api/driver/state', null, t1)).json.active.id, o.id);
    for (const s of ['arrived', 'riding', 'done']) assert.strictEqual((await call('POST', `/api/driver/orders/${o.id}/status`, { status: s }, t1)).code, 200, s);
    r = await call('GET', '/api/admin/overview', null, 'adm');
    assert.strictEqual(r.json.stats.done, 1); assert.ok(r.json.stats.revenue >= 500, 'сумма поездок');
    assert.strictEqual((await call('POST', `/api/admin/orders/${o.id}/cancel`, {}, 'adm')).code, 409, 'завершённый не отменить');

    // отмена диспетчером
    const o2 = (await call('POST', '/api/orders', trip('+7 701 555 44 33'))).json;
    assert.strictEqual((await call('POST', `/api/admin/orders/${o2.id}/cancel`, {}, 'adm')).code, 200);
    assert.strictEqual((await call('GET', '/api/orders/' + o2.id)).json.status, 'cancelled');

    // блокировка
    assert.strictEqual((await call('POST', `/api/admin/drivers/${d2.id}/block`, { blocked: true }, 'adm')).code, 200);
    assert.strictEqual((await call('GET', '/api/driver/state', null, t2)).code, 401, 'заблокированного выбросило');
    assert.strictEqual((await call('POST', '/api/drivers/login', { phone: '+77011110002', pin: '1234' })).code, 403, 'войти нельзя');
    const o3 = (await call('POST', '/api/orders', trip('+7 701 777 66 55'))).json;
    assert.strictEqual((await call('POST', `/api/admin/orders/${o3.id}/assign`, { driverId: d2.id }, 'adm')).code, 409, 'заблокированному не назначить');
    await call('POST', `/api/admin/drivers/${d2.id}/block`, { blocked: false }, 'adm');
    assert.strictEqual((await call('POST', '/api/drivers/login', { phone: '+77011110002', pin: '1234' })).code, 200, 'после разблокировки вход работает');
    assert.strictEqual((await fetch(BASE + '/admin/')).status, 200, 'страница диспетчера');
    console.log('Диспетчер: проверки пройдены');
  } catch (e) { console.error('ПРОВАЛ:', e.message); process.exitCode = 1; }
  finally { await new Promise(r => { srv.on('exit', r); srv.kill(); }); for (const f of [DATA, DATA + '.tmp']) try { fs.unlinkSync(f); } catch (e) { } process.exit(process.exitCode || 0); }
})();
