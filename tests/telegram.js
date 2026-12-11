'use strict';
// Проверка бота и панели диспетчера: вместо настоящего Telegram поднимается его имитация.
const { spawn } = require('child_process'), http = require('http'), assert = require('assert'), os = require('os'), path = require('path'), fs = require('fs');
const calls = []; let queue = [], mid = 100, uid = 0;
const fake = http.createServer((req, res) => {
  let b = ''; req.on('data', c => b += c); req.on('end', () => {
    const method = /\/bot[^/]+\/(\w+)/.exec(req.url)[1], p = b ? JSON.parse(b) : {};
    let result = true;
    if (method === 'getMe') result = { username: 'zhol_test_bot' };
    else if (method === 'getUpdates') result = queue.splice(0);
    else if (method === 'sendMessage') result = { message_id: ++mid };
    if (method !== 'getUpdates') calls.push({ method, p, result });
    setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, result })); }, method === 'getUpdates' ? 120 : 0);
  });
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, what) { for (let i = 0; i < 80; i++) { const v = fn(); if (v) return v; await sleep(50); } throw new Error('не дождались: ' + what); }
const sent = (chat, re) => calls.find(c => c.method === 'sendMessage' && String(c.p.chat_id) === String(chat) && re.test(c.p.text));
const edited = (chat, re) => calls.find(c => c.method === 'editMessageText' && String(c.p.chat_id) === String(chat) && re.test(c.p.text));
const message = (chat, text) => queue.push({ update_id: ++uid, message: { chat: { id: chat, type: 'private' }, text } });
const press = (chat, msgId, data) => queue.push({ update_id: ++uid, callback_query: { id: 'q' + uid, data, message: { chat: { id: chat }, message_id: msgId } } });

(async () => {
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  const PORT = 3600 + Math.floor(Math.random() * 300), BASE = 'http://127.0.0.1:' + PORT;
  const DATA = path.join(os.tmpdir(), 'zhol-tg-' + process.pid + '.json');
  for (const f of [DATA, DATA + '.tmp']) try { fs.unlinkSync(f); } catch (e) { }
  const srv = spawn('node', [path.join(__dirname, '..', 'server', 'server.js')], { env: Object.assign({}, process.env, { PORT, DATA_FILE: DATA, ADMIN_TOKEN: 'adm', TELEGRAM_BOT_TOKEN: 'T', TELEGRAM_API_BASE: 'http://127.0.0.1:' + fake.address().port }), stdio: 'inherit' });
  const call = async (method, p, body, token) => {
    const r = await fetch(BASE + p, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}), body: body ? JSON.stringify(body) : undefined });
    return { code: r.status, json: await r.json().catch(() => ({})) };
  };
  try {
    for (let i = 0; i < 40; i++) { try { await fetch(BASE + '/api/status'); break; } catch (e) { await sleep(100); } }
    await waitFor(() => calls.find(c => c.method === 'getMe'), 'getMe');
    await sleep(200);

    const mk = async (phone, name) => (await call('POST', '/api/drivers/register', { phone, pin: '1234', name, car: 'Camry', plate: 'A1' })).json.token;
    const t1 = await mk('+77011110001', 'Ерлан'), t2 = await mk('+77011110002', 'Марат');

    // привязка Telegram
    let r = await call('POST', '/api/driver/telegram-link', {}, t1);
    assert.strictEqual(r.code, 200); assert.ok(r.json.url.includes('zhol_test_bot'), 'ссылка на бота');
    message(111, '/start ' + r.json.code);
    const r2 = await call('POST', '/api/driver/telegram-link', {}, t2); message(222, '/start ' + r2.json.code);
    await waitFor(() => sent(111, /Готово/) && sent(222, /Готово/), 'подтверждение привязки');
    message(333, '/start неверныйкод'); await waitFor(() => sent(333, /устарел/), 'неверный код');
    assert.ok((await call('GET', '/api/driver/state', null, t1)).json.me.tg.linked, 'привязка видна в приложении');

    // новый заказ приходит обоим
    const o = (await call('POST', '/api/orders', { phone: '+7 701 999 88 77', tariff: 0, dist: 1.5, dur: 6, from: { lat: 49.4667, lng: 57.4167, address: 'Улица А <1>' }, to: { lat: 49.472, lng: 57.43, address: 'Улица Б' } })).json;
    const n1 = await waitFor(() => sent(111, /Новый заказ/), 'заказ водителю 1'), n2 = await waitFor(() => sent(222, /Новый заказ/), 'заказ водителю 2');
    assert.ok(!/999 88 77/.test(n1.p.text), 'телефона в рассылке нет');
    assert.ok(/&lt;1&gt;/.test(n1.p.text), 'адрес экранирован');
    assert.strictEqual(n1.p.reply_markup.inline_keyboard[0][0].callback_data, 'acc:' + o.id);

    // повышение цены обновляет сообщения у водителей
    assert.strictEqual((await call('POST', `/api/orders/${o.id}/raise`, { add: 100 })).code, 200);
    await waitFor(() => edited(111, /\+100/), 'цена обновлена в боте');

    // первый принимает, второй опаздывает
    press(111, n1.result.message_id, 'acc:' + o.id);
    const card = await waitFor(() => edited(111, /Заказ ваш/), 'карточка водителю 1');
    assert.ok(/999 88 77/.test(card.p.text), 'после принятия виден телефон');
    await waitFor(() => edited(222, /уже занят/), 'второму: заказ занят');
    press(222, n2.result.message_id, 'acc:' + o.id);
    await waitFor(() => calls.find(c => c.method === 'answerCallbackQuery' && c.p.show_alert && /занят/.test(c.p.text)), 'второму отказ');
    assert.strictEqual((await call('GET', '/api/orders/' + o.id)).json.status, 'accepted');

    // статусы кнопками бота
    for (const [s, next] of [['arrived', 'riding'], ['riding', 'done']]) {
      press(111, n1.result.message_id, `st:${o.id}:${s}`);
      await waitFor(async () => 1, 'пауза'); await sleep(250);
      assert.strictEqual((await call('GET', '/api/orders/' + o.id)).json.status, next === 'riding' ? 'arrived' : 'riding', 'статус ' + s);
    }
    press(111, n1.result.message_id, `st:${o.id}:done`); await sleep(300);
    assert.strictEqual((await call('GET', '/api/orders/' + o.id)).json.status, 'done');

    // отказ водителя возвращает заказ в поиск и оповещает остальных
    const o2 = (await call('POST', '/api/orders', { phone: '+7 701 555 44 33', tariff: 1, dist: 2, from: { lat: 49.4667, lng: 57.4167 }, to: { lat: 49.472, lng: 57.43 } })).json;
    const m1 = await waitFor(() => calls.filter(c => c.method === 'sendMessage' && String(c.p.chat_id) === '111' && /Новый заказ/.test(c.p.text)).pop() !== n1 && calls.filter(c => c.method === 'sendMessage' && String(c.p.chat_id) === '111' && /Новый заказ/.test(c.p.text)).pop(), 'второй заказ');
    press(111, m1.result.message_id, 'acc:' + o2.id); await waitFor(() => edited(111, /ждёте|едете/i) || edited(111, /Заказ ваш/), 'принят'); await sleep(200);
    const before = calls.filter(c => c.method === 'sendMessage' && String(c.p.chat_id) === '222' && /Новый заказ/.test(c.p.text)).length;
    press(111, m1.result.message_id, 'rel:' + o2.id); await sleep(400);
    assert.strictEqual((await call('GET', '/api/orders/' + o2.id)).json.status, 'searching', 'после отказа заказ снова в поиске');
    assert.ok(calls.filter(c => c.method === 'sendMessage' && String(c.p.chat_id) === '222' && /Новый заказ/.test(c.p.text)).length > before, 'остальные получили заказ заново');

    // команды /off и /stop
    message(222, '/off'); await waitFor(() => sent(222, /выключены/), '/off');
    await call('POST', `/api/orders/${o2.id}/cancel`, {});
    const o3 = (await call('POST', '/api/orders', { phone: '+7 701 777 66 55', tariff: 0, dist: 1, from: { lat: 49.4667, lng: 57.4167 }, to: { lat: 49.472, lng: 57.43 } })).json;
    await sleep(400);
    assert.ok(!calls.find(c => c.method === 'sendMessage' && String(c.p.chat_id) === '222' && c.p.reply_markup && JSON.stringify(c.p.reply_markup).includes(o3.id)), 'с /off заказы не приходят');

    // панель диспетчера
    assert.strictEqual((await call('GET', '/api/admin/overview')).code, 401, 'без токена нельзя');
    assert.strictEqual((await call('GET', '/api/admin/overview', null, 'wrong')).code, 401, 'чужой токен');
    r = await call('GET', '/api/admin/overview', null, 'adm');
    assert.strictEqual(r.code, 200); assert.strictEqual(r.json.stats.done, 1); assert.strictEqual(r.json.stats.driversTotal, 2);
    assert.ok(r.json.stats.revenue >= 500, 'выручка считается');
    const d2 = r.json.drivers.find(d => d.name === 'Марат');
    assert.strictEqual((await call('POST', `/api/admin/orders/${o3.id}/assign`, { driverId: d2.id }, 'adm')).code, 200, 'назначение водителю');
    await waitFor(() => sent(222, /Заказ ваш/), 'карточка назначенному водителю');
    assert.strictEqual((await call('GET', '/api/driver/state', null, t2)).json.active.id, o3.id, 'в приложении появился активный заказ');
    assert.strictEqual((await call('POST', `/api/admin/orders/${o3.id}/cancel`, {}, 'adm')).code, 200);
    assert.strictEqual((await call('GET', '/api/orders/' + o3.id)).json.status, 'cancelled');
    assert.strictEqual((await call('POST', `/api/admin/drivers/${d2.id}/block`, { blocked: true }, 'adm')).code, 200);
    assert.strictEqual((await call('GET', '/api/driver/state', null, t2)).code, 401, 'заблокированного выбросило');
    assert.strictEqual((await call('POST', '/api/drivers/login', { phone: '+77011110002', pin: '1234' })).code, 403, 'войти нельзя');
    assert.strictEqual((await fetch(BASE + '/admin/')).status, 200, 'страница диспетчера');
    console.log('Telegram и диспетчер: проверки пройдены');
  } catch (e) { console.error('ПРОВАЛ:', e.message); process.exitCode = 1; }
  finally { await new Promise(r => { srv.on('exit', r); srv.kill(); }); fake.close(); for (const f of [DATA, DATA + '.tmp']) try { fs.unlinkSync(f); } catch (e) { } process.exit(process.exitCode || 0); }
})();
