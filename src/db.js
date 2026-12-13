import crypto from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import config from './config.js';

mkdirSync(dirname(config.db), { recursive: true });

export const db = new DatabaseSync(config.db);

db.exec(`
CREATE TABLE IF NOT EXISTS accounts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  email        TEXT UNIQUE NOT NULL,
  password     TEXT NOT NULL,
  domain       TEXT,
  proxy        TEXT,
  status       TEXT NOT NULL DEFAULT 'pending', -- pending|registered|failed|logged_in|banned
  error_code   INTEGER,
  message      TEXT,
  user_id      TEXT,
  plan         TEXT,
  plan_raw     TEXT,
  cookies      TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_accounts_status ON accounts(status);

CREATE TABLE IF NOT EXISTS runs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL,
  threads    INTEGER,
  total      INTEGER,
  ok         INTEGER DEFAULT 0,
  failed     INTEGER DEFAULT 0,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  ended_at   TEXT
);
`);

/** Additive migrations: keep old databases working. */
for (const stmt of [
  "ALTER TABLE accounts ADD COLUMN plan_expire INTEGER",
  "ALTER TABLE accounts ADD COLUMN plan_days INTEGER",
]) {
  try {
    db.exec(stmt);
  } catch {
    /* column already exists */
  }
}

const ins = db.prepare(
  `INSERT INTO accounts (email, password, domain, proxy, status, error_code, message)
   VALUES (?, ?, ?, ?, ?, ?, ?)
   ON CONFLICT(email) DO UPDATE SET
     password=excluded.password, proxy=excluded.proxy,
     status=excluded.status, error_code=excluded.error_code,
     message=excluded.message, updated_at=datetime('now')`
);

export function saveAccount(a) {
  ins.run(
    a.email,
    a.password,
    a.domain ?? null,
    a.proxy ?? null,
    a.status ?? 'pending',
    a.error_code ?? null,
    a.message ?? null
  );
}

const upd = db.prepare(
  `UPDATE accounts SET status=?, error_code=?, message=?, user_id=?, plan=?, plan_raw=?,
     cookies=?, plan_expire=?, plan_days=?, updated_at=datetime('now') WHERE email=?`
);

export function updateAccount(email, patch) {
  const cur = db.prepare('SELECT * FROM accounts WHERE email=?').get(email) ?? {};
  // An explicit `null`/`''` in the patch must clear the column. Using `??`
  // alone silently kept the old value, so a recovered account kept showing a
  // stale "verification email timeout" message forever.
  const keep = (key, fallback = null) =>
    Object.hasOwn(patch, key) ? (patch[key] ?? null) : (cur[key] ?? fallback);
  const cookies = Object.hasOwn(patch, 'cookies')
    ? patch.cookies
      ? JSON.stringify(patch.cookies)
      : null
    : cur.cookies ?? null;
  upd.run(
    keep('status', 'pending'),
    keep('error_code'),
    keep('message'),
    keep('user_id'),
    keep('plan'),
    keep('plan_raw'),
    cookies,
    keep('plan_expire'),
    keep('plan_days'),
    email
  );
}

export const listAccounts = (limit = 50) =>
  db.prepare('SELECT * FROM accounts ORDER BY id DESC LIMIT ?').all(limit);

/** Every account that has a password, oldest first (stable export order). */
export const exportsForFile = ({ status = null, plan = null } = {}) => {
  const where = ['password IS NOT NULL', "password != ''"];
  const args = [];
  if (status) {
    where.push('status = ?');
    args.push(status);
  }
  if (plan) {
    where.push('plan = ?');
    args.push(plan);
  }
  return db
    .prepare(`SELECT email, password, status, plan, user_id FROM accounts WHERE ${where.join(' AND ')} ORDER BY id ASC`)
    .all(...args);
};

/** Insert-or-update many accounts from an imported file. */
export function importAccounts(accounts) {
  let added = 0;
  const stmt = db.prepare(
    `INSERT INTO accounts (email, password, status) VALUES (?, ?, 'pending')
     ON CONFLICT(email) DO UPDATE SET password=excluded.password, updated_at=datetime('now')`
  );
  const exists = db.prepare('SELECT 1 FROM accounts WHERE email=?');
  for (const a of accounts) {
    const had = exists.get(a.email);
    stmt.run(a.email, a.password);
    if (!had) added++;
  }
  return { total: accounts.length, added, updated: accounts.length - added };
}

export const statAccounts = () =>
  db.prepare('SELECT status, COUNT(*) n FROM accounts GROUP BY status').all();

/** Row counts so a destructive action can state exactly what it will erase. */
export function counts() {
  return {
    accounts: db.prepare('SELECT COUNT(*) n FROM accounts').get().n,
    runs: db.prepare('SELECT COUNT(*) n FROM runs').get().n,
  };
}

/** Wipe accounts + run history. Settings are intentionally kept. */
export function wipeAccounts() {
  const before = counts();
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM accounts').run();
    db.prepare('DELETE FROM runs').run();
    db.exec("DELETE FROM sqlite_sequence WHERE name IN ('accounts','runs')");
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return before;
}

/** Delete accounts filtered by status or plan. */
export function deleteAccounts({ status = null, plan = null } = {}) {
  const where = [];
  const args = [];
  if (status) {
    where.push('status = ?');
    args.push(status);
  }
  if (plan) {
    where.push('plan = ?');
    args.push(plan);
  }
  if (!where.length) throw new Error('filter kosong');
  const r = db.prepare(`DELETE FROM accounts WHERE ${where.join(' AND ')}`).run(...args);
  return r.changes;
}

export function newRun(kind, threads, total) {
  const r = db.prepare('INSERT INTO runs (kind, threads, total) VALUES (?, ?, ?)').run(kind, threads, total);
  return Number(r.lastInsertRowid);
}

export function endRun(id, ok, failed) {
  db.prepare(`UPDATE runs SET ok=?, failed=?, ended_at=datetime('now') WHERE id=?`).run(ok, failed, id);
}

export function genPassword(len = config.runner.passwordLength) {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digit = '23456789';
  const sym = '!@#$%';
  const pick = s => s[crypto.randomInt(s.length)];
  let p = [pick(upper), pick(lower), pick(digit), pick(sym)];
  const all = upper + lower + digit + sym;
  while (p.length < len) p.push(pick(all));
  for (let i = p.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [p[i], p[j]] = [p[j], p[i]];
  }
  return p.join('');
}
