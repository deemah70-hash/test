'use strict';
// Хранилище данных: файл (по умолчанию) или PostgreSQL (если задан DATABASE_URL).
// В обоих случаях сервер держит данные в памяти, а сюда сохраняет снимок раз в пару секунд.
const fs = require('fs');

function fileStore(file) {
  return {
    kind: 'file',
    async load() { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; } },
    async save(data) { fs.writeFileSync(file + '.tmp', JSON.stringify(data)); fs.renameSync(file + '.tmp', file); }
  };
}

function pgStore(pool) {
  return {
    kind: 'postgres',
    async init() { await pool.query('CREATE TABLE IF NOT EXISTS kv (key text PRIMARY KEY, value jsonb NOT NULL)'); },
    async load() {
      const r = await pool.query("SELECT value FROM kv WHERE key = 'db'");
      return r.rows[0] ? r.rows[0].value : null;
    },
    async save(data) {
      await pool.query("INSERT INTO kv (key, value) VALUES ('db', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify(data)]);
    }
  };
}

module.exports = { fileStore, pgStore };
