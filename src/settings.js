import crypto from 'node:crypto';
import { db, genPassword } from './db.js';
import config from './config.js';

db.exec(`
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

/** Defaults come from .env so existing deployments keep working. */
const DEFAULTS = {
  threads: config.runner.threads,
  count: config.runner.registerCount,
  password_len: config.runner.passwordLength,
  delay_ms: config.runner.delayMs,
  pipeline: 1, // akun "in flight" per worker (1 = sequential; >1 belum terbukti lebih cepat)
  domains: '',
  proxy_list: config.proxy.list,
  emailqu_timeout_ms: config.emailqu.pollTimeoutMs,
  emailqu_poll_ms: config.emailqu.pollIntervalMs,
  // password strategy
  password_mode: 'random', // random | fixed | list | template
  password_fixed: '',
  password_list: '',
  password_template: '',
};

const readable = new Set(Object.keys(DEFAULTS));

/** Modes accepted by `password_mode`. */
export const PASSWORD_MODES = ['random', 'fixed', 'list', 'template'];

const getStmt = db.prepare('SELECT value FROM settings WHERE key=?');
const setStmt = db.prepare(
  `INSERT INTO settings (key, value) VALUES (?, ?)
   ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=datetime('now')`
);

export function getSetting(key) {
  if (!readable.has(key)) throw new Error(`unknown setting: ${key}`);
  const row = getStmt.get(key);
  if (!row) return DEFAULTS[key];
  if (typeof DEFAULTS[key] === 'number') {
    const n = Number(row.value);
    return Number.isFinite(n) ? n : DEFAULTS[key];
  }
  return row.value;
}

export function setSetting(key, value) {
  if (!readable.has(key)) throw new Error(`unknown setting: ${key}`);

  let v = value;
  if (typeof DEFAULTS[key] === 'number') {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${key} harus angka >= 0`);
    v = String(Math.trunc(n));
  } else {
    v = String(value ?? '');
  }

  if (key === 'password_mode') {
    const m = String(v).trim().toLowerCase();
    if (!PASSWORD_MODES.includes(m)) {
      throw new Error(`mode harus salah satu: ${PASSWORD_MODES.join(', ')}`);
    }
    v = m;
  }
  if (key === 'password_len') {
    const n = Number(v);
    if (n < 8 || n > 64) throw new Error('password_len harus 8-64');
  }
  if (key === 'password_list') {
    // normalise to comma separated, drop blanks
    v = String(v)
      .split(/[\n,]/)
      .map(s => s.trim())
      .filter(Boolean)
      .join(',');
  }
  if (key === 'password_template' && v && !/\{rand(:\d+)?\}/.test(v)) {
    throw new Error('template harus punya {rand} atau {rand:N}');
  }

  setStmt.run(key, String(v));
  return getSetting(key);
}

export function allSettings() {
  const out = {};
  for (const k of readable) out[k] = getSetting(k);
  return out;
}

export function resetSettings() {
  db.prepare('DELETE FROM settings').run();
  pwSeq = 0;
  return allSettings();
}

/** Domain list as array (empty = let emailqu pick a random domain). */
export function domainList() {
  const raw = getSetting('domains');
  if (!raw) return [];
  return String(raw)
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}

export function proxyListOverride() {
  const raw = getSetting('proxy_list');
  if (!raw) return '';
  return String(raw).trim();
}

/* ------------------------------------------------------------------ */
/* password strategy                                                   */
/* ------------------------------------------------------------------ */

const TPL_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const pickChar = () => TPL_CHARS[crypto.randomInt(TPL_CHARS.length)];

/** `{rand}` = 8 random chars, `{rand:12}` = 12 random chars. */
function expandTemplate(tpl) {
  return String(tpl).replace(/\{rand(?::(\d+))?\}/g, (_, n) => {
    const len = Math.min(Math.max(Number(n) || 8, 1), 64);
    let s = '';
    for (let i = 0; i < len; i++) s += pickChar();
    return s;
  });
}

/**
 * Rotation counter for `password_mode=list`.
 *
 * Persisted in the settings table under a private key so a service restart
 * does not rewind rotation and hand out the same password again.
 */
const PW_SEQ_KEY = '__pw_seq';
const seqStmt = db.prepare('SELECT value FROM settings WHERE key=?');
const seqSet = db.prepare(
  `INSERT INTO settings (key, value) VALUES (?, ?)
   ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=datetime('now')`
);

let pwSeq = (() => {
  const n = Number(seqStmt.get(PW_SEQ_KEY)?.value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
})();

function bumpSeq() {
  const v = pwSeq++;
  try {
    seqSet.run(PW_SEQ_KEY, String(pwSeq));
  } catch {
    /* counter persistence is best-effort; rotation still works in-process */
  }
  return v;
}

/**
 * Password used for the next registration, following the saved strategy.
 * Throws with an actionable message when the chosen mode is not configured.
 */
export function nextPassword() {
  const mode = getSetting('password_mode');
  const seq = bumpSeq();

  if (mode === 'fixed') {
    const v = getSetting('password_fixed');
    if (!v) throw new Error('password_mode=fixed tapi password_fixed kosong — set lewat /password');
    return v;
  }

  if (mode === 'list') {
    const list = String(getSetting('password_list') || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (!list.length) throw new Error('password_mode=list tapi password_list kosong — set lewat /password');
    return list[seq % list.length];
  }

  if (mode === 'template') {
    const tpl = getSetting('password_template');
    if (!tpl) throw new Error('password_mode=template tapi password_template kosong — set lewat /password');
    return expandTemplate(tpl);
  }

  return genPassword(getSetting('password_len'));
}

/** Human readable summary of the current password strategy. */
export function passwordSummary() {
  const mode = getSetting('password_mode');
  if (mode === 'fixed') return getSetting('password_fixed') || '(kosong)';
  if (mode === 'list') {
    const list = String(getSetting('password_list') || '').split(',').filter(Boolean);
    return list.length ? `${list.length} password bergiliran` : '(kosong)';
  }
  if (mode === 'template') return getSetting('password_template') || '(kosong)';
  return `random ${getSetting('password_len')} karakter`;
}

/** Reset the rotation counter so list mode starts from the first entry. */
export function resetPasswordSeq() {
  pwSeq = 0;
  try {
    seqSet.run(PW_SEQ_KEY, '0');
  } catch {
    /* ignore */
  }
}
