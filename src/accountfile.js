import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const EMAIL_RE = /^[^\s@|:,]+@[^\s@|:,]+\.[^\s@|:,]+$/;

/**
 * Parse one account line. Accepted shapes:
 *   email|password   email:password   email,password   email<TAB>password   email password
 * Lines starting with # or // are comments. Returns null for anything unusable.
 */
export function parseLine(raw) {
  if (typeof raw !== 'string') return null;
  const line = raw.trim();
  if (!line || line.startsWith('#') || line.startsWith('//')) return null;

  // prefer explicit separators in order of reliability
  let parts = null;
  for (const sep of ['|', '\t', ':', ',', ';']) {
    if (line.includes(sep)) {
      const p = line.split(sep);
      if (p.length >= 2) {
        // password may contain the separator (e.g. "a:b") -> join the rest back
        parts = [p[0], p.slice(1).join(sep)];
        break;
      }
    }
  }
  if (!parts) {
    const sp = line.split(/\s+/);
    if (sp.length >= 2) parts = [sp[0], sp.slice(1).join(' ')];
  }
  if (!parts) return null;

  const email = parts[0].trim().toLowerCase();
  const password = parts[1].trim();
  if (!EMAIL_RE.test(email) || !password) return null;
  if (/\s/.test(email)) return null;
  return { email, password };
}

/** Parse a whole file listing. Returns { accounts, skipped } (de-duped by email). */
export function parseList(text) {
  const seen = new Map();
  let skipped = 0;
  for (const line of String(text).split(/\r?\n/)) {
    const acc = parseLine(line);
    if (!acc) {
      if (line.trim()) skipped++;
      continue;
    }
    seen.set(acc.email, acc);
  }
  return { accounts: [...seen.values()], skipped };
}

export function readListFile(path) {
  return parseList(readFileSync(path, 'utf8'));
}

/** Serialise accounts to text. separator: '|' | ':' | ',' | '\t' */
export function formatList(accounts, separator = '|') {
  return accounts.map(a => `${a.email}${separator}${a.password}`).join('\n') + '\n';
}

export function writeListFile(path, accounts, { separator = '|', append = false } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const body = formatList(accounts, separator);
  if (append) {
    writeFileSync(path, body, { flag: 'a' });
  } else {
    writeFileSync(path, body);
  }
  return { path, count: accounts.length };
}
