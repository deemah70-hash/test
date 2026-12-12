'use strict';
// Ночной тариф, комментарий и способ оплаты, ссылка для близких, история поездок водителя.
const { spawn } = require('child_process'), assert = require('assert'), os = require('os'), path = require('path'), fs = require('fs');
const PORT = 3600 + Math.floor(Math.random() * 300), BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'zhol-feat-' + process.pid + '.json');
for (const f of [DATA, DATA + '.tmp']) try { fs.unlinkSync(f); } catch (e) { }
const srv = spawn('node', [path.join(__dirname, '..', 'server', 'server.js')], {
  env: Object.assign({}, process.env, { PORT, DATA_FILE: DATA, NIGHT_FROM: '0', NIGHT_TO: '24', NIGHT_K: '1.2', ORDERS_PER_MIN: '500' }), stdio: 'inherit'
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function call(method, p, body, token) {
  const r = await fetch(BASE + p, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}), body: body ? JSON.stringify(body) : undefined });
  return { code: r.status, json: await r.json().catch(() => ({})), raw: r };
}
const trip = (phone, extra) => Object.assign({ phone, tariff: 0, dist: 3, dur: 9, from: { lat: 49.4667, lng: 57.4167, address: 'Улица А' }, to: { lat: 49.472, lng: 57.43, address: 'Улица Б' } }, extra);

(async () => {
  try {
    for (let i = 0; i < 40; i++) { try { await fetch(BASE + '/api/status'); break; } catch (e) { await sleep(100); } }

    // тарифы приходят с сервера, ночью цена выше
    let r = await call('GET', '/api/tariffs');
    assert.strictEqual(r.json.tariffs.length, 2); assert.strictEqual(r.json.tariffs[0].n, 'Эконом');
    assert.strictEqual(r.json.night.active, true); assert.strictEqual(r.json.night.k, 1.2);
    r = await call('POST', '/api/orders', trip('+77010000001'));
    const o1 = r.json, base = 350 + o1.dist * 110;
    assert.strictEqual(o1.price, Math.max(500, Math.round(base * 1.2 / 50) * 50), 'ночная цена считается по формуле');
    assert.ok(o1.price > Math.max(500, Math.round(base / 50) * 50) || o1.price === 500, 'ночью не дешевле дневной');

    // комментарий и способ оплаты
    assert.strictEqual(o1.pay, 'cash'); assert.strictEqual(o1.note, '');
    await call('POST', `/api/orders/${o1.id}/cancel`, {});
    assert.strictEqual((await call('POST', '/api/orders', trip('+77010000002', { pay: 'card' }))).code, 400, 'неизвестный способ оплаты');
    r = await call('POST', '/api/orders', trip('+77010000002', { pay: 'transfer', note: 'Подъезд 3, ' + 'x'.repeat(300) }));
    assert.strictEqual(r.code, 201); assert.strictEqual(r.json.pay, 'transfer'); assert.strictEqual(r.json.note.length, 140, 'комментарий обрезается');
    const o2 = r.json;

    // водитель видит комментарий только после принятия
    const tok = (await call('POST', '/api/drivers/register', { phone: '+77011110001', pin: '1234', name: 'Ерлан', car: 'Camry', plate: 'A1' })).json.token;
    let st = (await call('GET', '/api/driver/state', null, tok)).json;
    assert.strictEqual(st.orders[0].note, undefined, 'в общем списке комментария нет');
    await call('POST', `/api/driver/orders/${o2.id}/accept`, {}, tok);
    st = (await call('GET', '/api/driver/state', null, tok)).json;
    assert.ok(/Подъезд 3/.test(st.active.note) && st.active.pay === 'transfer', 'после принятия виден комментарий и способ оплаты');

    // ссылка для близких: без телефонов и без доступа к управлению заказом
    assert.ok(/^[a-f0-9]{16}$/.test(o2.share) && o2.share !== o2.id, 'отдельный идентификатор для ссылки');
    r = await call('GET', '/api/track/' + o2.share);
    assert.strictEqual(r.code, 200); assert.strictEqual(r.json.status, 'accepted'); assert.strictEqual(r.json.driver.plate, 'A1');
    const flat = JSON.stringify(r.json);
    assert.ok(!/7701000000|7701111000|phone/.test(flat) && !flat.includes(o2.id), 'в ссылке нет телефонов и идентификатора заказа');
    assert.strictEqual((await call('GET', '/api/track/0000000000000000')).code, 404);
    assert.strictEqual((await call('GET', '/api/track/' + o2.id)).code, 404, 'идентификатор заказа не работает как ссылка');
    const page = await fetch(BASE + '/t/' + o2.share); assert.strictEqual(page.status, 200); assert.ok(/<title>/.test(await page.text()), 'страница слежения');

    // история поездок водителя
    for (const s of ['arrived', 'riding', 'done']) await call('POST', `/api/driver/orders/${o2.id}/status`, { status: s }, tok);
    await call('POST', `/api/orders/${o2.id}/rate`, { stars: 5 });
    r = await call('GET', '/api/driver/trips', null, tok);
    assert.strictEqual(r.json.trips.length, 1); assert.strictEqual(r.json.trips[0].price, o2.price); assert.strictEqual(r.json.trips[0].rating, 5);
    assert.strictEqual((await call('GET', '/api/driver/trips')).code, 401, 'без входа история недоступна');
    r = await call('GET', '/api/track/' + o2.share);
    assert.strictEqual(r.json.status, 'done'); assert.strictEqual(r.json.driver, null, 'после поездки водитель не показывается');
    console.log('Новые фишки: проверки пройдены');
  } catch (e) { console.error('ПРОВАЛ:', e.message); process.exitCode = 1; }
  finally { await new Promise(r => { srv.on('exit', r); srv.kill(); }); for (const f of [DATA, DATA + '.tmp']) try { fs.unlinkSync(f); } catch (e) { } process.exit(process.exitCode || 0); }
})();
