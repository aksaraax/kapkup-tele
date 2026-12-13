import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Load .env from the project root (Node >=20.12 built-in, no dotenv dep).
const envPath = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(envPath)) {
  try {
    process.loadEnvFile(envPath);
  } catch {
    /* malformed .env is non-fatal; fall back to real env */
  }
}

export default {
  // --- CapCut ---
  capcut: {
    host: process.env.CAPCUT_HOST || 'https://www.capcut.com',
    commerceHost: process.env.CAPCUT_COMMERCE_HOST || 'https://commerce-api-sg.capcut.com',
    aid: '348188',
    appName: 'cc_web',
    pf: '7',
    appvr: process.env.CAPCUT_APPVER || '5.8.0',
    sdkVersion: '48.0.0',
    channel: 'sg',
    lan: 'en',
    loc: 'en',
    signSalt: '9e2c',
    signTail: '11ac',
    timeoutMs: Number(process.env.CAPCUT_TIMEOUT_MS || 30000),
  },

  // --- Email provider ---
  emailqu: {
    base: process.env.EMAILQU_BASE || 'https://emailqu.com',
    // custom domains: comma separated, used instead of /api/domains/random
    customDomains: (process.env.EMAILQU_DOMAINS || '')
      .split(',').map(s => s.trim()).filter(Boolean),
    pollIntervalMs: Number(process.env.EMAILQU_POLL_MS || 4000),
    pollTimeoutMs: Number(process.env.EMAILQU_TIMEOUT_MS || 180000),
  },

  // --- Runner ---
  runner: {
    threads: Number(process.env.THREADS || 5),
    registerCount: Number(process.env.COUNT || 10),
    passwordLength: Number(process.env.PASSWORD_LEN || 14),
    delayMs: Number(process.env.DELAY_MS || 1500),
  },

  // --- Proxy ---
  proxy: {
    // file path or inline list: http://user:pass@host:port, socks5://host:port
    list: process.env.PROXY_LIST || '',
    file: process.env.PROXY_FILE || '',
    // Accept the values people actually write in .env. Comparing against '0'
    // alone made PROXY_ROTATE=false (the obvious spelling) mean "rotate on".
    rotate: !/^(0|false|no|off)$/i.test(String(process.env.PROXY_ROTATE ?? '').trim()),
  },

  // --- Telegram ---
  telegram: {
    token: process.env.TG_TOKEN || '',
    // comma separated numeric ids allowed to use the bot
    admins: (process.env.TG_ADMINS || '').split(',').map(s => Number(s.trim())).filter(Boolean),
  },

  // --- Storage ---
  db: process.env.DB_PATH || new URL('../data/capcut.db', import.meta.url).pathname,
};
