'use strict';
// Telegram-бот для водителей: новые заказы с кнопкой «Принять», номер пассажира, статусы поездки.
// Работает через long polling, внешний адрес и webhook не нужны. Без TELEGRAM_BOT_TOKEN выключен.
const crypto = require('crypto');
const esc = s => String(s == null ? '' : s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const money = n => n.toLocaleString('ru-RU') + ' ₸';
const ya = (a, b) => `https://yandex.kz/maps/?rtext=${a ? a.lat + ',' + a.lng : ''}~${b.lat},${b.lng}&rtt=auto`;

function createBot(ctx) {
  const token = process.env.TELEGRAM_BOT_TOKEN || '';
  const enabled = !!token;
  const base = (process.env.TELEGRAM_API_BASE || 'https://api.telegram.org') + '/bot' + token + '/';
  let username = process.env.TELEGRAM_BOT_USERNAME || '';

  async function call(method, params) {
    const r = await fetch(base + method, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params || {}) });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error(method + ': ' + (j.description || r.status));
    return j.result;
  }
  const send = (chat, text, kb) => call('sendMessage', { chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: kb ? { inline_keyboard: kb } : undefined });
  const edit = (chat, id, text, kb) => call('editMessageText', { chat_id: chat, message_id: id, text, parse_mode: 'HTML', reply_markup: { inline_keyboard: kb || [] } }).catch(() => { });

  function card(o) {
    const head = { accepted: 'Заказ ваш, едете к пассажиру', arrived: 'Вы на месте, ждёте пассажира', riding: 'Поездка идёт', done: 'Поездка завершена' }[o.status] || 'Заказ';
    const text = `<b>${head}</b>\n${esc(o.from.address || 'Точка отправления')} → ${esc(o.to.address || 'Точка назначения')}\n${money(o.price)} · ${o.dist.toFixed(1)} км` + (o.status !== 'done' ? `\nПассажир: ${esc(o.phone)}` : '');
    const kb = [];
    if (o.status === 'accepted' || o.status === 'arrived') kb.push([{ text: 'Маршрут к пассажиру', url: ya(null, o.from) }]);
    if (o.status === 'riding') kb.push([{ text: 'Маршрут к месту назначения', url: ya(o.from, o.to) }]);
    const nx = { accepted: ['arrived', 'Я на месте'], arrived: ['riding', 'Начать поездку'], riding: ['done', 'Завершить поездку'] }[o.status];
    if (nx) kb.push([{ text: nx[1], callback_data: `st:${o.id}:${nx[0]}` }]);
    if (o.status === 'accepted' || o.status === 'arrived') kb.push([{ text: 'Отказаться', callback_data: 'rel:' + o.id }]);
    return { text, kb };
  }
  const newText = o => `<b>Новый заказ</b>\n${esc(o.from.address || 'Точка отправления')} → ${esc(o.to.address || 'Точка назначения')}\n${money(o.price)}${o.bonus ? ` (+${o.bonus} ₸ к цене)` : ''} · ${o.dist.toFixed(1)} км`;
  const track = (o, chat, r) => { (o.tgMsgs = o.tgMsgs || []).push({ chat, id: r.message_id }); ctx.save(); };

  /* ---- то, что вызывает сервер ---- */
  function notifyNew(o, excludeId) {
    if (!enabled) return;
    const text = newText(o);
    for (const d of Object.values(ctx.db.drivers)) {
      if (!d.tgChat || d.tgOn === false || d.blocked || d.id === excludeId || ctx.activeOf(d)) continue;
      send(d.tgChat, text, [[{ text: 'Принять', callback_data: 'acc:' + o.id }]]).then(r => track(o, d.tgChat, r)).catch(e => console.error('Telegram:', e.message));
    }
  }
  function refreshNew(o) {
    if (!enabled) return;
    for (const m of o.tgMsgs || []) edit(m.chat, m.id, newText(o), [[{ text: 'Принять', callback_data: 'acc:' + o.id }]]);
  }
  function closeOrder(o, text, exceptChat) {
    if (!enabled) return;
    const keep = [];
    for (const m of o.tgMsgs || []) {
      if (exceptChat && m.chat === exceptChat) keep.push(m); else edit(m.chat, m.id, text);
    }
    o.tgMsgs = keep;
  }
  function showCard(d, o) {
    if (!enabled || !d.tgChat) return;
    const c = card(o), m = (o.tgMsgs || []).find(x => x.chat === d.tgChat);
    if (m) edit(m.chat, m.id, c.text, c.kb);
    else send(d.tgChat, c.text, c.kb).then(r => track(o, d.tgChat, r)).catch(e => console.error('Telegram:', e.message));
  }
  const say = (chat, text) => { if (enabled && chat) send(chat, esc(text)).catch(() => { }); };
  function linkCode(d) {
    const codes = ctx.db.tgCodes = ctx.db.tgCodes || {};
    for (const [c, v] of Object.entries(codes)) if (v.exp < Date.now()) delete codes[c];
    const code = crypto.randomBytes(5).toString('hex');
    codes[code] = { driverId: d.id, exp: Date.now() + 15 * 60000 };
    ctx.save();
    return { code, url: username ? `https://t.me/${username}?start=${code}` : null };
  }

  /* ---- входящие сообщения ---- */
  async function onMessage(m) {
    if (!m.chat || m.chat.type !== 'private' || typeof m.text !== 'string') return;
    const db = ctx.db, chat = String(m.chat.id);
    const cmd = /^\/(\w+)(?:@\w+)?(?:\s+(\S+))?/.exec(m.text.trim());
    const me = Object.values(db.drivers).find(d => d.tgChat === chat);
    const c = cmd && cmd[1];
    if (c === 'start' && cmd[2]) {
      const rec = (db.tgCodes || {})[cmd[2]], d = rec && rec.exp > Date.now() && db.drivers[rec.driverId];
      if (!d) return void send(chat, 'Код устарел. Нажмите «Подключить Telegram» в приложении водителя ещё раз.');
      delete db.tgCodes[cmd[2]];
      for (const x of Object.values(db.drivers)) if (x.tgChat === chat) x.tgChat = null;
      d.tgChat = chat; d.tgOn = true; ctx.save();
      return void send(chat, `Готово, ${esc(d.name)}. Сюда будут приходить новые заказы с кнопкой «Принять».\n/off выключить уведомления, /on включить, /stop отключить бота.`);
    }
    if (!me) return void send(chat, 'Чтобы получать заказы, нажмите «Подключить Telegram» в приложении водителя.');
    if (c === 'off') { me.tgOn = false; ctx.save(); return void send(chat, 'Уведомления выключены. /on включит снова.'); }
    if (c === 'on') { me.tgOn = true; ctx.save(); return void send(chat, 'Уведомления включены.'); }
    if (c === 'stop') { me.tgChat = null; ctx.save(); return void send(chat, 'Бот отключён от вашего аккаунта.'); }
    send(chat, 'Команды: /off, /on, /stop');
  }
  async function onCallback(q) {
    const db = ctx.db, chat = q.message && String(q.message.chat.id), mid = q.message && q.message.message_id;
    const answer = (text, alert) => call('answerCallbackQuery', { callback_query_id: q.id, text, show_alert: !!alert }).catch(() => { });
    const d = Object.values(db.drivers).find(x => x.tgChat === chat);
    if (!d || d.blocked) return void answer('Бот не подключён', true);
    const m = /^(acc|st|rel):([a-f0-9]{24})(?::(\w+))?$/.exec(q.data || '');
    const o = m && db.orders[m[2]];
    if (!o) return void answer('Заказ не найден', true);
    if (m[1] === 'acc') {
      const r = ctx.accept(d, o, true);
      if (r.error) { answer(r.error, true); if (o.status !== 'searching') edit(chat, mid, 'Заказ уже занят или отменён'); return; }
      const c = card(o); await edit(chat, mid, c.text, c.kb); return void answer('Заказ ваш');
    }
    if (m[1] === 'st') {
      const r = ctx.advance(d, o, m[3], true);
      if (r.error) return void answer(r.error, true);
      const c = card(o); await edit(chat, mid, c.text, c.kb); return void answer();
    }
    const r = ctx.release(d, o);
    if (r.error) return void answer(r.error, true);
    await edit(chat, mid, 'Вы отказались от заказа'); answer();
  }

  async function loop() {
    let offset = 0;
    for (;;) {
      try {
        const ups = await call('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] });
        for (const u of ups) {
          offset = u.update_id + 1;
          try { if (u.message) await onMessage(u.message); else if (u.callback_query) await onCallback(u.callback_query); }
          catch (e) { console.error('Telegram:', e.message); }
        }
      } catch (e) { console.error('Telegram:', e.message); await sleep(5000); }
    }
  }
  function start() {
    if (!enabled) return;
    call('getMe').then(r => { username = username || r.username || ''; console.log('Telegram-бот подключён: @' + username); }).catch(e => console.error('Telegram:', e.message));
    loop();
  }
  return { enabled, start, notifyNew, refreshNew, closeOrder, showCard, say, linkCode, username: () => username };
}

module.exports = { createBot };
