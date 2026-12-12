'use strict';
// Проверка экранов: пассажир и водитель открываются в jsdom и проходят заказ целиком через настоящий сервер.
// Карта Яндекса заменена заглушкой, внешних запросов нет.
const { spawn } = require('child_process'), assert = require('assert'), os = require('os'), path = require('path'), fs = require('fs');
const { JSDOM, VirtualConsole } = require('jsdom');
const PORT = 4100 + Math.floor(Math.random() * 300), BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'zhol-ui-' + process.pid + '.json');
for (const f of [DATA, DATA + '.tmp']) try { fs.unlinkSync(f); } catch (e) { }
const srv = spawn('node', [path.join(__dirname, '..', 'server', 'server.js')], { env: Object.assign({}, process.env, { PORT, DATA_FILE: DATA }), stdio: 'inherit' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const errors = [], windows = [];
async function waitFor(fn, what) { for (let i = 0; i < 80; i++) { try { const v = fn(); if (v) return v; } catch (e) { } await sleep(50); } throw new Error('не дождались: ' + what); }

async function open(file, setup) {
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => errors.push(file + ': ' + e.message));
  vc.on('error', (...a) => errors.push(file + ': ' + a.join(' ')));
  const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const dom = new JSDOM(html, {
    url: BASE + '/', runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(w) {
      w.fetch = (u, o) => (String(u).startsWith('/') ? fetch(BASE + u, o) : Promise.reject(new Error('offline')));
      setup && setup(w);
    }
  });
  windows.push(dom.window);
  return dom.window;
}
const text = (w, sel) => (w.document.querySelector(sel) || {}).textContent || '';
const stubYmaps = w => {
  const bag = () => ({ items: new Set(), add(x) { this.items.add(x); }, remove(x) { this.items.delete(x); } });
  w.ymaps = {
    ready: f => f(),
    Map: class { constructor() { this.geoObjects = bag(); this.controls = { add() { } }; this.events = { add() { } }; } setCenter() { } setBounds() { } },
    Placemark: class { constructor(c) { this.geometry = { c, setCoordinates(x) { this.c = x; }, getCoordinates() { return this.c; } }; this.events = { add() { } }; } },
    Polyline: class { constructor() { this.geometry = { getBounds() { return [[0, 0], [1, 1]]; } }; } },
    templateLayoutFactory: { createClass: () => ({}) },
    route: () => Promise.reject(new Error('нет')), geocode: () => Promise.reject(new Error('нет')),
    coordSystem: { geo: { getDistance: (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) * 111000 } }
  };
  w.CONFIG = { API_KEY: 'test', GEO_KEY: 'test' };
};

(async () => {
  try {
    for (let i = 0; i < 40; i++) { try { await fetch(BASE + '/api/status'); break; } catch (e) { await sleep(100); } }
    const reg = await (await fetch(BASE + '/api/drivers/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: '+77011110001', pin: '1234', name: 'Ерлан', car: 'Toyota Camry, белая', plate: '123abc04' }) })).json();

    // водитель: экран входа и работа
    const login = await open('driver/index.html');
    assert.ok(/Войти/.test(text(login, '#app')), 'экран входа водителя');
    login.close();
    const drv = await open('driver/index.html', w => { w.localStorage.setItem('dtok', reg.token); w.localStorage.setItem('donline', '1'); });
    await waitFor(() => /Ждём заказы/.test(text(drv, '#app')), 'экран ожидания заказов');
    assert.ok(/Ерлан/.test(text(drv, '#app')) && /На линии/.test(text(drv, '#app')), 'шапка водителя');

    // пассажир: выбор точек, цена, заказ
    const pas = await open('passenger/index.html', stubYmaps);
    pas.eval('init()');
    assert.ok(/Откуда/.test(text(pas, '#p')), 'экран выбора точек');
    pas.eval('setPoint([49.4667,57.4167]); setPoint([49.472,57.43]);');
    await waitFor(() => pas.document.querySelectorAll('.tf').length === 2, 'два тарифа');
    assert.ok(/₸/.test(text(pas, '.cta')), 'кнопка заказа с ценой');
    assert.ok(pas.document.querySelector('#note') && pas.document.querySelectorAll('.chip').length >= 2, 'поле комментария и способы оплаты');
    pas.document.querySelector('#note').value = 'Подъезд 3, домофон 25';
    pas.eval("setPay('transfer')");
    assert.strictEqual(pas.document.querySelector('#note').value, 'Подъезд 3, домофон 25', 'комментарий не теряется при перерисовке');
    pas.document.querySelector('#phone').value = '+7 701 999 88 77';
    pas.eval('orderTaxi()');
    await waitFor(() => pas.document.querySelector('.searchbar'), 'экран поиска водителя');
    assert.ok(/Предложите больше/.test(text(pas, '#p')), 'можно поднять цену');
    pas.eval('raise(50)');
    await waitFor(() => /\+50/.test(text(pas, '#p')), 'цена повышена');

    // водитель принимает
    await drv.eval('tick()');
    await waitFor(() => drv.document.querySelector('.card .price'), 'заказ у водителя');
    const id = drv.eval('S.orders[0].id');
    drv.eval(`accept('${id}')`);
    await waitFor(() => /Я на месте/.test(text(drv, '#dock')), 'кнопка статуса у водителя');
    assert.ok(/999 88 77/.test(text(drv, '#app')), 'телефон пассажира у водителя');
    assert.ok(/Подъезд 3, домофон 25/.test(text(drv, '#app')) && /переводом/.test(text(drv, '#app')), 'комментарий и способ оплаты у водителя');

    // пассажир видит водителя
    await pas.eval('tick()');
    await waitFor(() => /Ерлан/.test(text(pas, '#p')) && /123ABC04/.test(text(pas, '#p')), 'карточка водителя у пассажира');
    assert.ok(pas.document.querySelectorAll('.st.on').length >= 2, 'шаги поездки');

    // поездка до конца
    for (const s of ['arrived', 'riding', 'done']) { drv.eval(`step('${id}','${s}')`); await sleep(150); }
    await pas.eval('tick()');
    await waitFor(() => /Приехали/.test(text(pas, '#p')), 'экран «Приехали»');
    pas.eval('rate(5)');
    await waitFor(() => /Спасибо за оценку/.test(text(pas, '#p')), 'оценка принята');
    await drv.eval('tick()');
    await waitFor(() => /1\s*поездок|1<\/b><span>поездок/.test(drv.document.querySelector('#app').innerHTML) || /★ 5/.test(text(drv, '#app')), 'статистика и оценка у водителя');

    // история поездок у водителя
    drv.eval('toggleTrips()');
    await waitFor(() => /Подъезд|Улица|₸/.test(text(drv, '#app')) && drv.document.querySelectorAll('.trip').length === 1, 'история поездок');

    // страница слежения для близких
    const share = pas.eval('order.share');
    const tr = await open('passenger/track.html', w => { w.history.pushState({}, '', '/t/' + share); });
    await waitFor(() => /Поездка завершена/.test(text(tr, '#p')), 'страница слежения');
    assert.ok(!/999 88 77/.test(text(tr, '#p')), 'на странице слежения нет телефона');

    // диспетчера нет
    assert.strictEqual((await fetch(BASE + '/admin/')).status, 404, 'страницы диспетчера нет');
    assert.strictEqual((await fetch(BASE + '/api/admin/overview')).status, 404, 'API диспетчера нет');

    assert.deepStrictEqual(errors, [], 'ошибки в браузерных скриптах: ' + errors.join('; '));
    console.log('Экраны: проверки пройдены');
  } catch (e) { console.error('ПРОВАЛ:', e.message); process.exitCode = 1; }
  finally {
    windows.forEach(w => { try { w.close(); } catch (e) { } });
    await new Promise(r => { srv.on('exit', r); srv.kill(); });
    for (const f of [DATA, DATA + '.tmp']) try { fs.unlinkSync(f); } catch (e) { }
    process.exit(process.exitCode || 0);
  }
})();
