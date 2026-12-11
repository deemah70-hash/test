'use strict';
// Push-уведомления: вместо push-сервиса браузера поднимается его имитация, настоящие зашифрованные сообщения расшифровываются в тесте.
// Заодно проверяются сервис-воркеры, манифесты, иконки и защита от чужих адресов подписки.
const { spawn } = require('child_process'), http = require('http'), crypto = require('crypto'), assert = require('assert'), os = require('os'), path = require('path'), fs = require('fs');
const ece = require('http_ece');
const reqs = [];
const fake = http.createServer((req, res) => {
  const chunks = []; req.on('data', c => chunks.push(c));
  req.on('end', () => { reqs.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks) }); res.writeHead(req.url === '/gone' ? 410 : 201); res.end(); });
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
let FP;
const mkSub = p => {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys(); const auth = crypto.randomBytes(16);
  return { ecdh, auth, sub: { endpoint: `http://127.0.0.1:${FP}${p}`, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } } };
};
const text = (r, k) => JSON.parse(ece.decrypt(r.body, { version: 'aes128gcm', privateKey: k.ecdh, authSecret: k.auth }).toString());
async function waitReq(p, k, re, what) {
  for (let i = 0; i < 60; i++) {
    for (const r of reqs.filter(x => x.path === p)) { try { const d = text(r, k); if (re.test(d.title)) return d; } catch (e) { } }
    await sleep(50);
  }
  throw new Error('не пришло уведомление: ' + what);
}
const count = p => reqs.filter(r => r.path === p).length;

(async () => {
  await new Promise(r => fake.listen(0, '127.0.0.1', r)); FP = fake.address().port;
  const PORT = 3600 + Math.floor(Math.random() * 300), BASE = 'http://127.0.0.1:' + PORT;
  const DATA = path.join(os.tmpdir(), 'zhol-push-' + process.pid + '.json');
  for (const f of [DATA, DATA + '.tmp']) try { fs.unlinkSync(f); } catch (e) { }
  const srv = spawn('node', [path.join(__dirname, '..', 'server', 'server.js')], {
    env: Object.assign({}, process.env, { PORT, DATA_FILE: DATA, PUSH_ALLOW_HTTP: '1', APP_OPEN_MS: '300', ORDERS_PER_MIN: '500', REGS_PER_10MIN: '50', SWEEP_MS: '150', T_SILENT_MS: '900' }), stdio: 'inherit'
  });
  const call = async (method, p, body, token) => {
    const r = await fetch(BASE + p, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}), body: body ? JSON.stringify(body) : undefined });
    return { code: r.status, json: await r.json().catch(() => ({})) };
  };
  const trip = phone => ({ phone, tariff: 0, dist: 1.5, dur: 6, from: { lat: 49.4667, lng: 57.4167, address: 'Улица А' }, to: { lat: 49.472, lng: 57.43, address: 'Улица Б' } });
  const order = async (phone, k) => { const id = (await call('POST', '/api/orders', trip(phone))).json.id; if (k) assert.strictEqual((await call('POST', `/api/orders/${id}/push`, { subscription: k.sub })).code, 200, 'подписка пассажира'); return id; };
  try {
    for (let i = 0; i < 40; i++) { try { await fetch(BASE + '/api/status'); break; } catch (e) { await sleep(100); } }

    // файлы приложения
    for (const [u, type] of [['/sw.js', 'javascript'], ['/driver/sw.js', 'javascript'], ['/manifest.webmanifest', 'manifest+json'], ['/driver/manifest.webmanifest', 'manifest+json'], ['/icon-192.png', 'png'], ['/icon-512.png', 'png'], ['/icon-180.png', 'png']]) {
      const r = await fetch(BASE + u); assert.strictEqual(r.status, 200, u); assert.ok((r.headers.get('content-type') || '').includes(type), u + ' тип ' + r.headers.get('content-type'));
    }
    assert.ok(/rel="manifest"/.test(await (await fetch(BASE + '/')).text()), 'манифест подключён у пассажира');
    assert.ok(/rel="manifest"/.test(await (await fetch(BASE + '/driver/')).text()), 'манифест подключён у водителя');
    assert.ok((await call('GET', '/api/push/key')).json.key.length > 40, 'публичный ключ VAPID');

    // защита подписок
    const tok = (await call('POST', '/api/drivers/register', { phone: '+77011110001', pin: '1234', name: 'Ерлан', car: 'Camry', plate: 'A1' })).json.token;
    const k1 = mkSub('/d1');
    assert.strictEqual((await call('POST', '/api/driver/push', { subscription: k1.sub })).code, 401, 'без входа нельзя');
    for (const ep of ['https://internal.example.com/x', 'http://169.254.169.254/latest', 'https://fcm.googleapis.com:8443/x', 'ftp://127.0.0.1/x', 'мусор'])
      assert.strictEqual((await call('POST', '/api/driver/push', { subscription: Object.assign({}, k1.sub, { endpoint: ep }) }, tok)).code, 400, 'чужой адрес: ' + ep);
    assert.strictEqual((await call('POST', '/api/driver/push', { subscription: { endpoint: k1.sub.endpoint, keys: { p256dh: '!!', auth: 'x' } } }, tok)).code, 400, 'плохие ключи');
    assert.strictEqual((await call('POST', '/api/driver/push', { subscription: k1.sub }, tok)).code, 200);

    // водитель «на линии», приложение закрылось: приходит push о новом заказе
    await call('GET', '/api/driver/state?online=1', null, tok);
    let id = await order('+77010000001');                                   // сразу после опроса приложение считается открытым
    await sleep(250); assert.strictEqual(count('/d1'), 0, 'при открытом приложении push не нужен');
    await call('POST', `/api/orders/${id}/cancel`, {});
    await sleep(400);                                                         // «приложение закрыли»
    const p1 = mkSub('/p1');
    id = await order('+77010000002', p1);
    const n = await waitReq('/d1', k1, /Новый заказ/, 'водителю о новом заказе');
    assert.ok(/Улица А/.test(n.body) && n.url === '/driver/', 'в уведомлении маршрут и ссылка');
    assert.ok(/^vapid t=/i.test(reqs.find(r => r.path === '/d1').headers.authorization), 'подпись VAPID');

    // пассажир узнаёт о водителе и о приезде
    assert.strictEqual((await call('POST', `/api/driver/orders/${id}/accept`, {}, tok)).code, 200);
    const f = await waitReq('/p1', p1, /Водитель найден/, 'пассажиру: водитель найден');
    assert.ok(/Ерлан/.test(f.body) && /A1/.test(f.body), 'имя и номер в уведомлении');
    await call('POST', `/api/driver/orders/${id}/status`, { status: 'arrived' }, tok);
    await waitReq('/p1', p1, /Водитель на месте/, 'пассажиру: водитель на месте');
    for (const s of ['riding', 'done']) await call('POST', `/api/driver/orders/${id}/status`, { status: s }, tok);

    // пассажир отменил: водитель узнаёт
    const p2 = mkSub('/p2'); id = await order('+77010000003', p2);
    await waitReq('/d1', k1, /Новый заказ/, 'второй заказ');
    await call('POST', `/api/driver/orders/${id}/accept`, {}, tok);
    await call('POST', `/api/orders/${id}/cancel`, {});
    await waitReq('/d1', k1, /Пассажир отменил/, 'водителю: пассажир отменил');

    // водитель замолчал: пассажиру сообщают, что ищут другого
    const p3 = mkSub('/p3'); id = await order('+77010000004', p3);
    await call('POST', `/api/driver/orders/${id}/accept`, {}, tok);
    await waitReq('/p3', p3, /Водитель найден/, 'третий заказ принят');
    await waitReq('/p3', p3, /не отвечает/, 'пассажиру: водитель не отвечает');
    await call('POST', `/api/orders/${id}/cancel`, {});

    // подписка, которую браузер удалил (410), стирается сама
    const tok2 = (await call('POST', '/api/drivers/register', { phone: '+77011110002', pin: '1234', name: 'Марат', car: 'Rio', plate: 'B2' })).json.token;
    const kg = mkSub('/gone');
    await call('POST', '/api/driver/push', { subscription: kg.sub }, tok2);
    await call('GET', '/api/driver/state?online=1', null, tok2); await sleep(400);
    id = await order('+77010000005'); await sleep(500);
    assert.strictEqual(count('/gone'), 1, 'первая попытка дошла');
    await call('POST', `/api/orders/${id}/cancel`, {});
    id = await order('+77010000006'); await sleep(500);
    assert.strictEqual(count('/gone'), 1, 'после 410 подписка удалена и больше не используется');
    await call('POST', `/api/orders/${id}/cancel`, {});

    // водитель ушёл с линии: заказы не приходят
    await call('GET', '/api/driver/state?online=0', null, tok);
    const before = count('/d1');
    id = await order('+77010000007'); await sleep(600);
    assert.strictEqual(count('/d1'), before, 'офлайн-водителю push не шлём');
    await call('POST', `/api/orders/${id}/cancel`, {});
    console.log('Push-уведомления: проверки пройдены');
  } catch (e) { console.error('ПРОВАЛ:', e.message); process.exitCode = 1; }
  finally { await new Promise(r => { srv.on('exit', r); srv.kill(); }); fake.close(); for (const f of [DATA, DATA + '.tmp']) try { fs.unlinkSync(f); } catch (e) { } process.exit(process.exitCode || 0); }
})();
