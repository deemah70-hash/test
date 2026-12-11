'use strict';
// Хранилище: файл проверяется всегда, PostgreSQL только если задан TEST_DATABASE_URL
// (пример: TEST_DATABASE_URL=postgres://user:pass@localhost:5432/zholtest npm test).
// Для PostgreSQL проверяются и сам слой хранения, и то, что сервер переживает перезапуск с теми же данными.
const assert = require('assert'), os = require('os'), path = require('path'), fs = require('fs');
const { spawn } = require('child_process');
const { pgStore, fileStore } = require('../server/storage');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fileCheck() {
  const f = path.join(os.tmpdir(), 'zhol-store-' + process.pid + '.json'), s = fileStore(f);
  const data = { orders: { a: { id: 'a', from: { address: 'Тест «ё»' } } }, drivers: {}, sessions: {} };
  assert.strictEqual(await s.load(), null, 'пустой файл');
  await s.save(data); assert.deepStrictEqual(await s.load(), data); fs.unlinkSync(f);
}

async function pgCheck(url) {
  const { Pool } = require('pg'), pool = new Pool({ connectionString: url, ssl: false });
  await pool.query('DROP TABLE IF EXISTS kv');
  const s = pgStore(pool);
  await s.init(); await s.init();
  assert.strictEqual(await s.load(), null, 'пустая база');
  const data = { orders: { a: { id: 'a', price: 500, from: { address: 'Тест «ё»' } } }, drivers: {}, sessions: {} };
  await s.save(data); assert.deepStrictEqual(await s.load(), data, 'снимок читается как записан');
  data.orders.a.price = 700; await s.save(data);
  assert.strictEqual((await s.load()).orders.a.price, 700, 'перезапись');
  await pool.query('DROP TABLE kv'); await pool.end();

  // сервер с PostgreSQL: данные должны пережить перезапуск
  const PORT = 3950 + Math.floor(Math.random() * 40), BASE = 'http://127.0.0.1:' + PORT;
  const run = () => spawn('node', [path.join(__dirname, '..', 'server', 'server.js')], { env: Object.assign({}, process.env, { PORT, DATABASE_URL: url, PGSSL: '0' }), stdio: 'inherit' });
  const up = async () => { for (let i = 0; i < 50; i++) { try { await fetch(BASE + '/api/status'); return; } catch (e) { await sleep(100); } } throw new Error('сервер не поднялся'); };
  const post = (p, b) => fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then(async r => ({ code: r.status, json: await r.json() }));
  let srv = run(); await up();
  const reg = await post('/api/drivers/register', { phone: '+77012223344', pin: '4321', name: 'Тест', car: 'Kia', plate: 'B2' });
  const ord = await post('/api/orders', { phone: '+7 701 000 11 22', tariff: 0, dist: 1, from: { lat: 49.4667, lng: 57.4167 }, to: { lat: 49.472, lng: 57.43 } });
  assert.strictEqual(reg.code, 201); assert.strictEqual(ord.code, 201);
  await new Promise(r => { srv.on('exit', r); srv.kill('SIGTERM'); });        // штатная остановка сохраняет данные
  srv = run(); await up();
  const again = await fetch(BASE + '/api/orders/' + ord.json.id).then(r => r.json());
  assert.strictEqual(again.status, 'searching', 'заказ пережил перезапуск');
  assert.strictEqual((await post('/api/drivers/login', { phone: '+77012223344', pin: '4321' })).code, 200, 'водитель пережил перезапуск');
  srv.kill();
  const p2 = new Pool({ connectionString: url, ssl: false }); await p2.query('DROP TABLE IF EXISTS kv'); await p2.end();
}

(async () => {
  await fileCheck();
  const url = process.env.TEST_DATABASE_URL;
  if (url) { await pgCheck(url); console.log('Хранилище: файл и PostgreSQL, проверки пройдены'); }
  else console.log('Хранилище: файл проверен, PostgreSQL пропущен (нет TEST_DATABASE_URL)');
  process.exit(0);
})().catch(e => { console.error('ПРОВАЛ:', e.message); process.exit(1); });
