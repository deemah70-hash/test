'use strict';
// Web Push: ключи VAPID создаются сами при первом запуске и хранятся вместе с остальными данными.
// Подписки принимаются только от настоящих push-сервисов браузеров, иначе сервер можно было бы заставить стучаться куда угодно.
const webpush = require('web-push');

const HOSTS = /(^|\.)(googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;
const B64 = /^[A-Za-z0-9_-]{8,200}$/;

function createPush(ctx) {
  const subject = process.env.PUSH_CONTACT || 'mailto:taxi@example.com';
  const allowLocal = process.env.PUSH_ALLOW_HTTP === '1';       // только для тестов: разрешает http://127.0.0.1
  function vapid() {
    if (!ctx.db.vapid) { ctx.db.vapid = webpush.generateVAPIDKeys(); ctx.save(); }
    return ctx.db.vapid;
  }
  function clean(sub) {
    if (!sub || typeof sub !== 'object' || typeof sub.endpoint !== 'string' || sub.endpoint.length > 700) return null;
    let u; try { u = new URL(sub.endpoint); } catch (e) { return null; }
    const real = u.protocol === 'https:' && u.port === '' && HOSTS.test(u.hostname);
    const local = allowLocal && u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
    if (!real && !local) return null;
    const k = sub.keys;
    if (!k || !B64.test(String(k.p256dh)) || !B64.test(String(k.auth))) return null;
    return { endpoint: sub.endpoint, keys: { p256dh: k.p256dh, auth: k.auth } };
  }
  async function send(sub, payload) {
    const v = vapid();
    const d = webpush.generateRequestDetails(sub, JSON.stringify(payload), { TTL: 120, urgency: 'high', vapidDetails: { subject, publicKey: v.publicKey, privateKey: v.privateKey } });
    const headers = Object.assign({}, d.headers); delete headers['Content-Length']; delete headers['content-length'];
    const r = await fetch(d.endpoint, { method: d.method, headers, body: d.body, signal: AbortSignal.timeout(8000) });
    if (r.status === 404 || r.status === 410) return 'gone';
    if (!r.ok) throw new Error('push-сервис ответил ' + r.status);
    return 'ok';
  }
  return { publicKey: () => vapid().publicKey, clean, send };
}

module.exports = { createPush };
