#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import config from './config.js';
import { runPool, checkPool } from './worker.js';
import { listAccounts, statAccounts, exportsForFile, importAccounts, db } from './db.js';
import { readListFile, writeListFile } from './accountfile.js';
import { proxyPool } from './proxy.js';
import { getSetting } from './settings.js';

// The pool is built from .env on import; the stored setting wins so that a
// proxy set (or cleared) through the bot also applies to CLI runs.
proxyPool.replace(getSetting('proxy_list'));

const argv = process.argv.slice(2);
const cmd = argv[0] || 'help';
const flag = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return def;
  const v = argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
};

const paint = (c, s) => `\x1b[${c}m${s}\x1b[0m`;
const log = e => {
  const tag =
    e.level === 'ok' ? paint(32, 'OK ') : e.level === 'fail' ? paint(31, 'ERR') : paint(36, 'INF');
  console.log(`${tag} [t${e.thread}] ${e.msg}${e.code ? ` (${e.code})` : ''}`);
};

switch (cmd) {
  case 'register': {
    const threads = Number(flag('threads', config.runner.threads));
    const count = Number(flag('count', config.runner.registerCount));
    console.log(
      `register: ${count} akun, ${threads} thread, proxy=${proxyPool.size}, domain=${
        config.emailqu.customDomains[0] || 'random'
      }`
    );
    const t0 = Date.now();
    const r = await runPool({ threads, count, mode: 'register', onEvent: log });
    console.log(
      `\nselesai ${((Date.now() - t0) / 1000).toFixed(1)}s — ok=${r.ok} gagal=${r.failed}`
    );
    process.exit(0);
    break;
  }

  case 'check': {
    const all = flag('all', false);
    const file = flag('file', false);
    let accounts;
    if (file && typeof file === 'string') {
      const parsed = readListFile(file);
      console.log(`file ${file}: ${parsed.accounts.length} akun, ${parsed.skipped} baris dilewati`);
      accounts = parsed.accounts;
    } else if (all) {
      accounts = db.prepare("SELECT email,password FROM accounts WHERE password IS NOT NULL").all();
    } else {
      accounts = listAccounts(Number(flag('limit', 20))).map(a => ({
        email: a.email,
        password: a.password,
      }));
    }
    if (!accounts.length) {
      console.log('tidak ada akun untuk dicek');
      process.exit(0);
    }
    console.log(`check: ${accounts.length} akun, ${config.runner.threads} thread`);
    const r = await checkPool(accounts, { threads: Number(flag('threads', config.runner.threads)), onEvent: log });
    console.log(`\nok=${r.ok} gagal=${r.failed}`);
    const proList = r.results.filter(x => x.ok && String(x.plan ?? '').toLowerCase() === 'pro');
    const freeList = r.results.filter(x => x.ok && String(x.plan ?? '').toLowerCase() !== 'pro');
    console.log(`\npro: ${proList.length}   free: ${freeList.length}   gagal: ${r.failed}`);
    for (const x of proList.slice(0, 20)) {
      const age = x.plan_days == null ? 'tidak diketahui' : x.plan_days <= 0 ? 'habis' : `${x.plan_days} hari`;
      console.log(`  ${x.email} — sisa ${age}`);
    }
    if (proList.length > 20) console.log(`  ... ${proList.length - 20} akun pro lagi di file`);

    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '');
    const out = typeof flag('out', false) === 'string' ? flag('out', false) : `data/check-${stamp}.txt`;
    const lines = r.results.map(x => {
      const email = String(x.email ?? '').trim();
      const pass = String(x.password ?? '').trim();
      if (!x.ok) return `${email}|${pass}|gagal|${String(x.message ?? 'error').replace(/\|/g, '/')}`;
      const plan = String(x.plan ?? '').toLowerCase() === 'pro' ? 'pro' : 'free';
      const dur =
        plan !== 'pro'
          ? '-'
          : x.plan_days == null
            ? 'tidak diketahui'
            : x.plan_days <= 0
              ? 'habis'
              : `${x.plan_days} hari`;
      return `${email}|${pass}|${plan}|${dur}`;
    });
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, lines.join('\n') + '\n', 'utf8');
    console.log(`\nfile: ${out} (${lines.length} baris)`);
    console.log('format: email|password|plan|durasi');
    process.exit(0);
    break;
  }

  case 'export': {
    const out = flag('out', 'data/accounts.txt');
    const sepFlag = String(flag('sep', '|'));
    const sep = sepFlag === 'tab' ? '\t' : sepFlag;
    const rows = exportsForFile({
      status: typeof flag('status', false) === 'string' ? flag('status', false) : null,
      plan: typeof flag('plan', false) === 'string' ? flag('plan', false) : null,
    });
    if (!rows.length) {
      console.log('tidak ada akun untuk diexport');
      process.exit(0);
    }
    const r = writeListFile(out, rows, { separator: sep, append: flag('append', false) === true });
    console.log(`export ${r.count} akun → ${r.path}  (format: email${sep === '\t' ? '<TAB>' : sep}password)`);
    process.exit(0);
    break;
  }

  case 'import': {
    const file = flag('file', false);
    if (!file || typeof file !== 'string') {
      console.log('pakai: node src/cli.js import --file akun.txt');
      process.exit(1);
    }
    const parsed = readListFile(file);
    if (!parsed.accounts.length) {
      console.log(`tidak ada akun valid di ${file} (${parsed.skipped} baris dilewati)`);
      process.exit(1);
    }
    const r = importAccounts(parsed.accounts);
    console.log(
      `import ${r.total} akun dari ${file} — baru=${r.added} update=${r.updated} (skip ${parsed.skipped})`
    );
    process.exit(0);
    break;
  }

  case 'list': {
    const rows = listAccounts(Number(flag('limit', 30)));
    if (!rows.length) {
      console.log('kosong');
      break;
    }
    for (const a of rows) {
      console.log(
        `${a.email}  [${a.status}]  plan=${a.plan ?? '-'}  code=${a.error_code ?? '-'}  ${a.message ?? ''}`
      );
    }
    break;
  }

  case 'stat': {
    console.table(statAccounts());
    break;
  }

  case 'proxy': {
    console.log(`proxy pool: ${proxyPool.size} entri (rotate=${proxyPool.rotate})`);
    for (const p of proxyPool.list) console.log(' ', p.replace(/:[^:@/]+@/, ':***@'));
    break;
  }

  case 'test': {
    console.log('test koneksi emailqu + capcut ...');
    const { EmailquClient } = await import('./emailqu.js');
    const { CapCutClient } = await import('./capcut.js');
    const e = new EmailquClient();
    const addr = await e.newAddress();
    console.log('  emailqu address:', addr);
    const inbox = await e.inbox(addr, 5);
    console.log('  inbox:', Array.isArray(inbox) ? `${inbox.length} pesan` : 'gagal');
    const c = new CapCutClient({ proxy: proxyPool.next() });
    const reg = await c.region();
    console.log('  capcut region:', JSON.stringify(reg.data).slice(0, 160));
    const info = await c.accountInfo();
    console.log('  account info:', JSON.stringify(info.data).slice(0, 160));
    c.close();
    break;
  }

  default:
    console.log(`CapCut bot CLI

  node src/cli.js register --threads 5 --count 20
  node src/cli.js check [--all] [--limit 20] [--threads 5] [--file akun.txt]
  node src/cli.js export [--out data/accounts.txt] [--sep '|'] [--status logged_in] [--plan pro] [--append]
  node src/cli.js import --file akun.txt
  node src/cli.js list [--limit 30]
  node src/cli.js stat
  node src/cli.js proxy
  node src/cli.js test

env: THREADS, COUNT, PROXY_LIST, PROXY_FILE, EMAILQU_DOMAINS,
     CAPCUT_HOST, TG_TOKEN, TG_ADMINS, DB_PATH
`);
}
