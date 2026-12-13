import { Bot, InlineKeyboard, InputFile } from 'grammy';
import config from './config.js';
import { runPool, checkPool } from './worker.js';
import { listAccounts, statAccounts, exportsForFile, importAccounts, db, counts, wipeAccounts, deleteAccounts } from './db.js';
import { readListFile, parseList } from './accountfile.js';
import { proxyPool } from './proxy.js';
import { liveStatus, progressBar, elapsed, eta } from './live.js';
import { allSettings, getSetting, setSetting, resetSettings, domainList, nextPassword, passwordSummary, PASSWORD_MODES, resetPasswordSeq } from './settings.js';

const { token, admins } = config.telegram;

// Apply the stored proxy list before any job can start. The pool is built from
// .env at import time, so without this a /proxy clear (or any proxy set from
// the bot) would be forgotten on restart and .env would silently win again.
proxyPool.replace(getSetting('proxy_list'));

if (!token) {
  console.error('TG_TOKEN belum diset. Export TG_TOKEN=<token bot> lalu jalankan lagi.');
  process.exit(1);
}

const bot = new Bot(token);

/** Running jobs + per-chat interaction state (wizard / awaiting input). */
const jobs = { register: null, check: null, cancel: false };
const chats = new Map();
const stateOf = id => {
  if (!chats.has(id)) chats.set(id, { flow: null });
  return chats.get(id);
};

/** Log every update so silence is diagnosable. */
bot.use(async (ctx, next) => {
  const kind = Object.keys(ctx.update || {}).find(k => k !== 'update_id') || 'unknown';
  const text = ctx.message?.text || ctx.callbackQuery?.data || ctx.message?.document?.file_name || '';
  console.log(`<< ${kind} from=${ctx.from?.id} ${String(text).slice(0, 60)}`);
  try {
    await next();
  } catch (err) {
    console.error(`!! handler error (${kind}):`, err?.message || err);
    throw err;
  }
});

bot.use(async (ctx, next) => {
  if (!admins.length) return next();
  const id = ctx.from?.id;
  if (!admins.includes(id)) {
    console.log(`   denied: ${id}`);
    await ctx.reply('akses ditolak');
    return;
  }
  return next();
});

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

const esc = s => String(s ?? '');

const mainKb = () =>
  new InlineKeyboard()
    .text('Register', 'menu:register')
    .text('Check', 'menu:check')
    .row()
    .text('Akun', 'menu:list')
    .text('Statistik', 'menu:stat')
    .row()
    .text('Export', 'menu:export')
    .text('Settings', 'menu:settings')
    .row()
    .text('Proxy', 'menu:proxy')
    .text('Status', 'menu:status')
    .row()
    .text('Hapus database', 'menu:wipe');

/** Group rows so output stays readable in Telegram. */
const chunk = (arr, n) => {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
};

/** "12 hari" / "hari ini" — human label for a remaining-days number. */
function planAge(days) {
  if (days == null) return null;
  if (days <= 0) return 'habis';
  if (days === 1) return '1 hari';
  return `${days} hari`;
}

/**
 * Duration label for the txt file.
 * pro + known days -> "30 hari"; pro + no date -> "tidak diketahui";
 * pro exhausted -> "habis"; non-pro -> "-".
 */
function durationLabel(r) {
  if (String(r.plan ?? '').toLowerCase() !== 'pro') return '-';
  const age = planAge(r.plan_days);
  return age ?? 'tidak diketahui';
}

/**
 * Machine-readable result file.
 * Line format: email|password|pro|30 hari  (or |free|- , |gagal|<reason>)
 */
function checkFileBody(results) {
  return results
    .map(r => {
      const email = String(r.email ?? '').trim();
      const pass = String(r.password ?? '').trim();
      if (!r.ok) return `${email}|${pass}|gagal|${String(r.message ?? 'error').replace(/\|/g, '/')}`;
      const plan = String(r.plan ?? '').toLowerCase() === 'pro' ? 'pro' : 'free';
      return `${email}|${pass}|${plan}|${durationLabel(r)}`;
    })
    .join('\n') + '\n';
}

/**
 * Chat summary. Never dumps thousands of rows — details go to the txt file.
 * pro lines still show remaining days because that is the point of the check.
 */
function checkReport(results, { file = null } = {}) {
  const ok = results.filter(r => r.ok);
  const bad = results.filter(r => !r.ok);
  const isPro = r => String(r.plan ?? '').toLowerCase() === 'pro';
  const pro = ok.filter(isPro);
  const free = ok.filter(r => !isPro(r));

  const lines = [];
  lines.push(`hasil check — ${results.length} akun`);
  lines.push(`sukses: ${ok.length}   gagal: ${bad.length}`);
  lines.push('');
  lines.push(`pro: ${pro.length}`);
  lines.push(`free: ${free.length}`);

  // Only pro rows are worth listing in chat: they carry the expiry.
  if (pro.length) {
    lines.push('');
    for (const r of pro.slice(0, 20)) {
      lines.push(`${esc(r.email)} — sisa ${durationLabel(r)}`);
    }
    if (pro.length > 20) lines.push(`... ${pro.length - 20} akun pro lagi di file`);
  }

  if (bad.length) {
    lines.push('');
    lines.push(`gagal: ${bad.length} (detail di file)`);
  }

  if (file) {
    lines.push('');
    lines.push('detail lengkap:');
    lines.push(file);
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* start / menu                                                        */
/* ------------------------------------------------------------------ */

bot.command('start', async ctx => {
  const stat = statAccounts();
  const total = stat.reduce((a, s) => a + s.n, 0);
  const lines = [
    'CapCut bot',
    '',
    `akun tersimpan: ${total}`,
    ...stat.map(s => `  ${s.status}: ${s.n}`),
    '',
    `threads: ${getSetting('threads')}`,
    `proxy: ${proxyPool.size ? proxyPool.size + ' entri' : 'direct'}`,
    `domain: ${domainList()[0] || 'random'}`,
  ];
  await ctx.reply(lines.join('\n'), { reply_markup: mainKb() });
});

bot.command('help', async ctx => {
  await ctx.reply(
    [
      'perintah:',
      '/register — mulai register (interaktif)',
      '/check — cek plan akun',
      '/status — job yang jalan',
      '/cancel — stop job',
      '/list [n] — daftar akun',
      '/stat — statistik',
      '/export [sep] — kirim txt',
      '/purge — hapus akun per status/plan',
      '/wipe — hapus SEMUA database akun',
      '/import <path> — import dari server',
      '/settings — ubah & simpan setting',
      '/password — atur password register',
      '/proxy — lihat / atur proxy',
      '',
      'kirim file .txt/.csv ke bot = import otomatis',
      'kirim "email|password" = tambah satu akun',
    ].join('\n'),
    { reply_markup: mainKb() }
  );
});

/* ------------------------------------------------------------------ */
/* interactive register wizard                                         */
/* ------------------------------------------------------------------ */

bot.command('register', async ctx => {
  if (jobs.register) {
    return ctx.reply(`register masih jalan (${jobs.register.count} akun). /status atau /cancel`);
  }
  const st = stateOf(ctx.chat.id);
  st.flow = { name: 'register', step: 'count' };
  const k = new InlineKeyboard();
  for (const n of [1, 5, 10, 25, 50]) k.text(String(n), `wiz:count:${n}`).row();
  k.text('batal', 'wiz:cancel');
  await ctx.reply(
    `mau berapa akun?\n\nthreads: ${getSetting('threads')} · password: ${passwordSummary()} · domain: ${
      domainList()[0] || 'random'
    }\n\nkirim angka, atau pilih:`,
    { reply_markup: k }
  );
});

bot.callbackQuery(/^wiz:count:(\d+)$/, async ctx => {
  await ctx.answerCallbackQuery();
  const n = Number(ctx.match[1]);
  const st = stateOf(ctx.chat.id);
  st.flow = { name: 'register', step: 'threads', count: n };
  const k = new InlineKeyboard();
  for (const t of [1, 2, 4, 8]) k.text(`${t} thread`, `wiz:threads:${t}`).row();
  k.text('batal', 'wiz:cancel');
  await ctx.reply(`${n} akun. pakai berapa thread?`, { reply_markup: k });
});

bot.callbackQuery(/^wiz:threads:(\d+)$/, async ctx => {
  await ctx.answerCallbackQuery();
  const threads = Number(ctx.match[1]);
  const st = stateOf(ctx.chat.id);
  const count = st.flow?.count ?? getSetting('count');
  st.flow = null;
  await startRegister(ctx, count, threads);
});

bot.callbackQuery('wiz:cancel', async ctx => {
  await ctx.answerCallbackQuery();
  stateOf(ctx.chat.id).flow = null;
  await ctx.editMessageText('dibatalkan');
});

/** Shared launcher used by command + wizard. */
async function startRegister(ctx, count, threads) {
  if (jobs.register) {
    return ctx.reply(`register masih jalan (${jobs.register.count} akun). /status atau /cancel`);
  }
  jobs.cancel = false;
  const job = { count, threads, ok: 0, failed: 0, done: 0, started: Date.now(), errors: [] };
  jobs.register = job;

  const live = liveStatus(bot.api, ctx.chat.id, () => {
    const done = Math.min(job.ok + job.failed, count);
    const pct = count ? Math.round((done / count) * 100) : 0;
    const bar = progressBar(done, count);
    const lines = [
      'register berjalan',
      bar + `  ${done}/${count} (${pct}%)`,
      '',
      `ok: ${job.ok}   gagal: ${job.failed}`,
      `thread: ${threads}   waktu: ${elapsed(job.started)}`,
    ];
    const e = eta(job.started, done, count);
    if (e) lines.push(`eta: ${e}`);
    if (job.errors.length) {
      lines.push('');
      lines.push('error terakhir:');
      for (const x of job.errors.slice(-3)) lines.push(`  ${x}`);
    }
    lines.push('', '/cancel untuk stop');
    return lines.join('\n');
  });

  await live.open(
    [
      'register berjalan',
      progressBar(0, count) + `  0/${count} (0%)`,
      '',
      `thread: ${threads}`,
      `domain: ${domainList()[0] || 'random'}`,
      `password: ${passwordSummary()}`,
      '',
      '/cancel untuk stop',
    ].join('\n')
  );
  const stopTicker = live.start();

  // fire-and-forget so other commands stay responsive
  runPool({
    threads,
    count,
    mode: 'register',
    shouldStop: () => jobs.cancel,
    onEvent: e => {
      if (e.level === 'ok' || e.level === 'fail') {
        if (e.level === 'ok') job.ok++;
        else {
          job.failed++;
          const msg = String(e.msg ?? '').slice(0, 80);
          if (msg) {
            job.errors.push(msg);
            if (job.errors.length > 10) job.errors.shift();
          }
        }
        live.tick();
      }
    },
  })
    .then(async r => {
      const secs = Math.round((Date.now() - job.started) / 1000);
      const lines = [
        'register selesai',
        progressBar(r.ok + r.failed, count) + `  ${r.ok + r.failed}/${count}`,
        '',
        `ok: ${r.ok}   gagal: ${r.failed}`,
        `waktu: ${secs}s`,
      ];
      if (job.errors.length) {
        lines.push('', 'error terakhir:');
        for (const x of job.errors.slice(-3)) lines.push(`  ${x}`);
      }
      await live.close(lines.join('\n'));
    })
    .catch(async err => {
      await live.close(`register error: ${err.message}`);
    })
    .finally(() => {
      stopTicker();
      jobs.register = null;
      jobs.cancel = false;
    });
}

/* ------------------------------------------------------------------ */
/* check                                                               */
/* ------------------------------------------------------------------ */

bot.command('check', async ctx => {
  const arg = ctx.match?.trim() || '';
  if (jobs.check) return ctx.reply(`check masih jalan (${jobs.check.total} akun). /status`);
  const st = stateOf(ctx.chat.id);

  if (!arg) {
    const k = new InlineKeyboard()
      .text('Semua akun', 'chk:all')
      .row()
      .text('20 terakhir', 'chk:20')
      .row()
      .text('Kirim file txt', 'chk:file');
    return ctx.reply('cek akun mana?', { reply_markup: k });
  }
  if (arg === 'all') return startCheck(ctx, db.prepare('SELECT email,password FROM accounts WHERE password IS NOT NULL').all());
  return startCheck(ctx, listAccounts(Number(arg) || 20).map(a => ({ email: a.email, password: a.password })));
});

bot.callbackQuery('chk:all', async ctx => {
  await ctx.answerCallbackQuery();
  await startCheck(ctx, db.prepare('SELECT email,password FROM accounts WHERE password IS NOT NULL').all());
});

bot.callbackQuery('chk:20', async ctx => {
  await ctx.answerCallbackQuery();
  await startCheck(ctx, listAccounts(20).map(a => ({ email: a.email, password: a.password })));
});

bot.callbackQuery('chk:file', async ctx => {
  await ctx.answerCallbackQuery();
  stateOf(ctx.chat.id).flow = { name: 'checkfile' };
  await ctx.reply('kirim file .txt berisi akun, langsung kucek.');
});

async function startCheck(ctx, rows) {
  if (!rows.length) return ctx.reply('tidak ada akun');
  if (jobs.check) return ctx.reply(`check masih jalan (${jobs.check.total} akun). /status`);

  const threads = getSetting('threads');
  const job = { total: rows.length, threads, done: 0, ok: 0, failed: 0, pro: 0, started: Date.now() };
  jobs.check = job;

  const live = liveStatus(bot.api, ctx.chat.id, () => {
    const pct = job.total ? Math.round((job.done / job.total) * 100) : 0;
    const lines = [
      'check berjalan',
      progressBar(job.done, job.total) + `  ${job.done}/${job.total} (${pct}%)`,
      '',
      `ok: ${job.ok}   gagal: ${job.failed}`,
      `pro: ${job.pro}`,
      `thread: ${threads}   waktu: ${elapsed(job.started)}`,
    ];
    const e = eta(job.started, job.done, job.total);
    if (e) lines.push(`eta: ${e}`);
    lines.push('', '/cancel untuk stop');
    return lines.join('\n');
  });

  await live.open(
    [
      'check berjalan',
      progressBar(0, job.total) + `  0/${job.total} (0%)`,
      '',
      `thread: ${threads}`,
      '',
      '/cancel untuk stop',
    ].join('\n')
  );
  const stopTicker = live.start();

  checkPool(rows, {
    threads,
    shouldStop: () => jobs.cancel,
    onEvent: e => {
      if (e.level === 'ok' || e.level === 'fail') {
        job.done++;
        if (e.level === 'ok') {
          job.ok++;
          if (String(e.plan ?? '').toLowerCase() === 'pro') job.pro++;
        } else job.failed++;
        live.tick();
      }
    },
  })
    .then(async r => {
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '');
      const name = `check-${stamp}.txt`;
      const body = checkFileBody(r.results);
      const sum = checkReport(r.results, { file: name });

      // Finalize the live message into the summary so no duplicate remains
      // and nothing is left stuck on "berjalan".
      await live.close(sum.slice(0, 3900));

      if (body.trim()) {
        await ctx
          .replyWithDocument(new InputFile(Buffer.from(body, 'utf8'), name), {
            caption: `${r.results.length} akun · format email|password|plan|durasi`,
          })
          .catch(err => ctx.reply(`gagal kirim file: ${err.message}`).catch(() => {}));
      }
    })
    .catch(err => live.close(`check error: ${err.message}`))
    .finally(() => {
      stopTicker();
      jobs.check = null;
      jobs.cancel = false;
    });
}

/* ------------------------------------------------------------------ */
/* status / cancel / list / stat                                       */
/* ------------------------------------------------------------------ */

bot.command('status', async ctx => {
  const lines = [];
  const r = jobs.register;
  if (r) {
    const secs = Math.round((Date.now() - r.started) / 1000);
    const done = r.ok + r.failed;
    lines.push(`register: ${done}/${r.count} — ${r.ok} ok / ${r.failed} gagal — ${secs}s`);
    const e1 = eta(r.started, done, r.count);
    if (e1) lines.push(`  eta ${e1}`);
  }
  const c = jobs.check;
  if (c) {
    lines.push(`check: ${c.done}/${c.total} — ${c.ok} ok / ${c.failed} gagal — pro ${c.pro}`);
    const e2 = eta(c.started, c.done, c.total);
    if (e2) lines.push(`  eta ${e2}`);
  }
  if (!lines.length) lines.push('idle — tidak ada job');
  await ctx.reply(lines.join('\n'));
});

bot.command('cancel', async ctx => {
  if (!jobs.register && !jobs.check) return ctx.reply('tidak ada job aktif');
  jobs.cancel = true;
  await ctx.reply('stop diminta — job berhenti setelah akun yang sedang jalan');
});

bot.command('list', async ctx => {
  const rows = listAccounts(Number(ctx.match?.trim()) || 25);
  if (!rows.length) return ctx.reply('kosong');
  const txt = rows
    .map(a => {
      const plan = String(a.plan ?? '').toLowerCase();
      let label;
      if (plan === 'pro') label = `pro · sisa ${planAge(a.plan_days) ?? 'tidak diketahui'}`;
      else if (a.status === 'failed') label = 'gagal';
      else if (plan === 'free') label = 'free';
      else label = a.status;
      return `${esc(a.email)}\n  ${label}${a.message ? ' · ' + a.message : ''}`;
    })
    .join('\n');
  await ctx.reply(txt.slice(0, 3900));
});

bot.command('stat', async ctx => {
  const s = statAccounts();
  if (!s.length) return ctx.reply('kosong');
  const total = s.reduce((a, x) => a + x.n, 0);
  const plans = db.prepare('SELECT plan, COUNT(*) n FROM accounts GROUP BY plan').all();
  const pro = plans.find(p => String(p.plan ?? '').toLowerCase() === 'pro')?.n ?? 0;
  const free = plans.find(p => String(p.plan ?? '').toLowerCase() === 'free')?.n ?? 0;
  const lines = [`total: ${total}`, ''];
  for (const x of s) lines.push(`${x.status}: ${x.n}`);
  lines.push('', `pro: ${pro}`);
  lines.push(`free: ${free}`);
  await ctx.reply(lines.join('\n'));
});

/* ------------------------------------------------------------------ */
/* export / import                                                     */
/* ------------------------------------------------------------------ */

bot.command('export', async ctx => {
  const arg = ctx.match?.trim();
  const sep = arg === ':' ? ':' : arg === 'comma' ? ',' : '|';
  const rows = exportsForFile();
  if (!rows.length) return ctx.reply('tidak ada akun untuk diexport');
  const safe = sep === ',' ? 'comma' : sep === ':' ? 'colon' : 'pipe';
  const body = rows.map(a => `${a.email}${sep}${a.password}`).join('\n') + '\n';
  await ctx.replyWithDocument(new InputFile(Buffer.from(body, 'utf8'), `accounts-${safe}.txt`), {
    caption: `${rows.length} akun · format email${sep}password`,
  });
});

bot.command('import', async ctx => {
  const file = ctx.match?.trim();
  if (!file) return ctx.reply('kirim: /import <path file di server>\natau kirim file .txt langsung ke bot');
  let parsed;
  try {
    parsed = readListFile(file);
  } catch (e) {
    return ctx.reply(`gagal baca ${file}: ${e.message}`);
  }
  if (!parsed.accounts.length) {
    return ctx.reply(`tidak ada akun valid di ${file} (${parsed.skipped} baris dilewati)`);
  }
  const r = importAccounts(parsed.accounts);
  await ctx.reply(`import ${r.total} akun — baru=${r.added} update=${r.updated} (skip ${parsed.skipped})`);
});

/** Document upload = auto detect, parse, then offer check or save. */
bot.on('message:document', async ctx => {
  const doc = ctx.message.document;
  if (!/\.(txt|csv)$/i.test(doc.file_name || '')) {
    return ctx.reply('hanya .txt atau .csv');
  }
  try {
    const link = await ctx.api.getFile(doc.file_id);
    const res = await fetch(`https://api.telegram.org/file/bot${token}/${link.file_path}`);
    const text = await res.text();
    const parsed = parseList(text);

    if (!parsed.accounts.length) {
      return ctx.reply(`file ${doc.file_name}: tidak ada akun valid (${parsed.skipped} baris dilewati)`);
    }

    const sample = parsed.accounts.slice(0, 3).map(a => `  ${a.email}`).join('\n');
    const k = new InlineKeyboard()
      .text(`Check ${parsed.accounts.length} akun`, 'file:check')
      .row()
      .text('Simpan ke DB', 'file:save')
      .row()
      .text('Check + simpan', 'file:both');

    stateOf(ctx.chat.id).flow = { name: 'file', accounts: parsed.accounts };

    await ctx.reply(
      `file ${doc.file_name}\n${parsed.accounts.length} akun terbaca, ${parsed.skipped} baris dilewati\n\ncontoh:\n${sample}\n\nmau diapakan?`,
      { reply_markup: k }
    );
  } catch (err) {
    await ctx.reply(`gagal baca file: ${err.message}`);
  }
});

const takeFileFlow = ctx => {
  const st = stateOf(ctx.chat.id);
  const acc = st.flow?.name === 'file' ? st.flow.accounts : null;
  st.flow = null;
  return acc;
};

bot.callbackQuery('file:save', async ctx => {
  await ctx.answerCallbackQuery();
  const acc = takeFileFlow(ctx);
  if (!acc) return ctx.reply('file sudah tidak aktif, kirim ulang');
  const r = importAccounts(acc);
  await ctx.reply(`disimpan — baru=${r.added} update=${r.updated}`);
});

bot.callbackQuery('file:check', async ctx => {
  await ctx.answerCallbackQuery();
  const acc = takeFileFlow(ctx);
  if (!acc) return ctx.reply('file sudah tidak aktif, kirim ulang');
  await startCheck(ctx, acc);
});

bot.callbackQuery('file:both', async ctx => {
  await ctx.answerCallbackQuery();
  const acc = takeFileFlow(ctx);
  if (!acc) return ctx.reply('file sudah tidak aktif, kirim ulang');
  const r = importAccounts(acc);
  await ctx.reply(`disimpan — baru=${r.added} update=${r.updated}`);
  await startCheck(ctx, acc);
});

/* ------------------------------------------------------------------ */
/* settings                                                            */
/* ------------------------------------------------------------------ */

const SETTING_LABELS = {
  password_mode: 'Mode password',
  password_fixed: 'Password tetap',
  password_list: 'Daftar password',
  password_template: 'Template password',
  password_len: 'Panjang password (mode random)',
  threads: 'Threads',
  count: 'Jumlah akun default',
  delay_ms: 'Delay antar akun (ms)',
  domains: 'Domain emailqu',
  proxy_list: 'Daftar proxy',
  emailqu_timeout_ms: 'Timeout email (ms)',
  emailqu_poll_ms: 'Interval polling email (ms)',
};

/** Keys shown in /settings, grouped so password stays at the top. */
const SETTING_ORDER = [
  'password_mode',
  'password_fixed',
  'password_list',
  'password_template',
  'password_len',
  'threads',
  'count',
  'delay_ms',
  'domains',
  'proxy_list',
  'emailqu_timeout_ms',
  'emailqu_poll_ms',
];

const settingsKb = () => {
  const k = new InlineKeyboard();
  for (const key of SETTING_ORDER) {
    k.text(SETTING_LABELS[key], `set:${key}`).row();
  }
  k.text('Reset ke default', 'set:__reset');
  return k;
};

const maskValue = (key, v) => {
  if (v === '' || v === null || v === undefined) return '-';
  if (key === 'password_fixed') return String(v).replace(/./g, '*');
  if (key === 'password_list') {
    const n = String(v).split(',').filter(Boolean).length;
    return `${n} entri`;
  }
  if (key === 'proxy_list') return `${String(v).split(',').filter(Boolean).length} entri`;
  return v;
};

const settingsText = () => {
  const s = allSettings();
  const lines = ['settings tersimpan:', ''];
  for (const key of SETTING_ORDER) {
    lines.push(`${SETTING_LABELS[key]}: ${maskValue(key, s[key])}`);
  }
  lines.push('', `password dipakai: ${passwordSummary()}`);
  return lines.join('\n');
};

bot.command('settings', async ctx => {
  await ctx.reply(settingsText(), { reply_markup: settingsKb() });
});

bot.callbackQuery('set:__reset', async ctx => {
  await ctx.answerCallbackQuery();
  resetSettings();
  proxyPool.replace(getSetting('proxy_list'));
  await ctx.reply(`direset ke default.\n\n${settingsText()}`, { reply_markup: settingsKb() });
});

bot.callbackQuery(/^set:(.+)$/, async ctx => {
  await ctx.answerCallbackQuery();
  const key = ctx.match[1];
  if (!SETTING_LABELS[key]) return ctx.reply('setting tidak dikenal');
  const st = stateOf(ctx.chat.id);
  st.flow = { name: 'setting', key };
  const cur = getSetting(key);
  await ctx.reply(
    `ubah ${SETTING_LABELS[key]}\nsekarang: ${cur || '(kosong)'}\n\nkirim nilai baru, atau /batal`,
    { reply_markup: new InlineKeyboard().text('batal', 'wiz:cancel') }
  );
});

/* ------------------------------------------------------------------ */
/* password                                                            */
/* ------------------------------------------------------------------ */

const MODE_HINT = {
  random: 'password acak sepanjang `password_len`',
  fixed: 'semua akun pakai satu password yang sama',
  list: 'password diambil bergiliran dari daftar',
  template: 'pola dengan {rand} / {rand:N} yang diisi acak',
};

const modeKb = () => {
  const cur = getSetting('password_mode');
  const k = new InlineKeyboard();
  for (const m of PASSWORD_MODES) {
    const label = `${m === cur ? '✓ ' : ''}${m}`;
    k.text(label, `pw:mode:${m}`).row();
  }
  k.text('test hasil', 'pw:test').row();
  k.text('Settings', 'menu:settings');
  return k;
};

const passwordText = () => {
  const s = allSettings();
  return [
    'pengaturan password',
    '',
    `mode: ${s.password_mode} — ${MODE_HINT[s.password_mode]}`,
    `dipakai sekarang: ${passwordSummary()}`,
    '',
    `password tetap: ${maskValue('password_fixed', s.password_fixed)}`,
    `daftar: ${maskValue('password_list', s.password_list)}`,
    `template: ${s.password_template || '-'}`,
    `panjang (mode random): ${s.password_len}`,
  ].join('\n');
};

bot.command('password', async ctx => {
  const arg = ctx.match?.trim();

  // quick set: /password 12345678   -> fixed mode
  if (arg && !PASSWORD_MODES.includes(arg)) {
    setSetting('password_mode', 'fixed');
    setSetting('password_fixed', arg);
    resetPasswordSeq();
    return ctx.reply(`password tetap diset (${arg.replace(/./g, '*')}) — semua akun baru pakai ini.\n\n${passwordText()}`, {
      reply_markup: modeKb(),
    });
  }

  // /password fixed|list|template|random
  if (arg && PASSWORD_MODES.includes(arg)) {
    setSetting('password_mode', arg);
    resetPasswordSeq();
    const st = stateOf(ctx.chat.id);
    st.flow = { name: 'setting', key: `password_${arg === 'random' ? 'len' : arg}` };
    if (arg === 'random') {
      st.flow = null;
      return ctx.reply(`mode random aktif.\n\n${passwordText()}`, { reply_markup: modeKb() });
    }
    return ctx.reply(
      `mode ${arg} aktif.\n${MODE_HINT[arg]}\n\nkirim nilainya sekarang, atau /batal`,
      { reply_markup: new InlineKeyboard().text('batal', 'wiz:cancel') }
    );
  }

  await ctx.reply(passwordText(), { reply_markup: modeKb() });
});

bot.callbackQuery(/^pw:mode:(\w+)$/, async ctx => {
  await ctx.answerCallbackQuery();
  const mode = ctx.match[1];
  if (!PASSWORD_MODES.includes(mode)) return ctx.reply('mode tidak dikenal');
  setSetting('password_mode', mode);
  resetPasswordSeq();

  if (mode === 'random') {
    return ctx.editMessageText(`mode random aktif.\n\n${passwordText()}`, { reply_markup: modeKb() });
  }

  const st = stateOf(ctx.chat.id);
  st.flow = { name: 'setting', key: `password_${mode}` };
  await ctx.editMessageText(
    `mode ${mode} aktif.\n${MODE_HINT[mode]}\n\nkirim nilainya sekarang, atau /batal`,
    { reply_markup: new InlineKeyboard().text('batal', 'wiz:cancel') }
  );
});

bot.callbackQuery('pw:test', async ctx => {
  await ctx.answerCallbackQuery();
  let sample;
  try {
    sample = [nextPassword(), nextPassword(), nextPassword()];
  } catch (e) {
    return ctx.reply(`gagal generate: ${e.message}`);
  }
  await ctx.reply(`3 contoh password berikutnya:\n${sample.map(s => '  ' + s).join('\n')}\n\n(counter bergeser 3)`);
});

/* ------------------------------------------------------------------ */
/* hapus database akun                                                 */
/* ------------------------------------------------------------------ */

/** Countdown text shared by /wipe and the menu button. */
const wipePrompt = () => {
  const c = counts();
  const s = statAccounts();
  const lines = [
    'HAPUS SEMUA DATABASE AKUN',
    '',
    `akun: ${c.accounts}`,
    ...s.map(x => `  ${x.status}: ${x.n}`),
    `riwayat job: ${c.runs}`,
    '',
    'settings, password, domain, proxy TIDAK dihapus.',
    '',
    'tindakan ini permanen dan tidak bisa dibatalkan.',
  ];
  return lines.join('\n');
};

const wipeKb = () =>
  new InlineKeyboard()
    .text('Ya, hapus semua', 'wipe:yes')
    .row()
    .text('Batal', 'wipe:no');

bot.command('wipe', async ctx => {
  if (jobs.register || jobs.check) {
    return ctx.reply('masih ada job jalan. /cancel dulu, baru hapus.');
  }
  await ctx.reply(wipePrompt(), { reply_markup: wipeKb() });
});

bot.callbackQuery('wipe:yes', async ctx => {
  await ctx.answerCallbackQuery({ text: 'menghapus...' });
  if (jobs.register || jobs.check) {
    return ctx.reply('masih ada job jalan — hapus dibatalkan. /cancel dulu.');
  }
  const before = wipeAccounts();
  await ctx.editMessageText(
    `database dihapus.\n\n${before.accounts} akun dan ${before.runs} riwayat job dibuang.\nsettings tetap utuh.`
  );
});

bot.callbackQuery('wipe:no', async ctx => {
  await ctx.answerCallbackQuery();
  await ctx.editMessageText('dibatalkan — tidak ada yang dihapus.');
});

/* hapus per status / plan */
bot.command('purge', async ctx => {
  const arg = (ctx.match || '').trim().toLowerCase();
  const k = new InlineKeyboard();
  if (!arg) {
    for (const st of ['pending', 'failed', 'logged_in']) {
      k.text(`status: ${st}`, `purge:status:${st}`).row();
    }
    k.text('plan: free', 'purge:plan:free').row();
    k.text('Hapus SEMUA', 'menu:wipe');
    return ctx.reply('hapus akun berdasarkan:', { reply_markup: k });
  }

  const [kind, value] = arg.split(/[:\s]+/);
  if (!['status', 'plan'].includes(kind) || !value) {
    return ctx.reply('format: /purge status failed\n/purge plan free');
  }
  const n = deleteAccounts({ [kind]: value });
  await ctx.reply(`dihapus ${n} akun dengan ${kind}=${value}.`);
});

bot.callbackQuery(/^purge:(status|plan):(.+)$/, async ctx => {
  await ctx.answerCallbackQuery();
  if (jobs.register || jobs.check) return ctx.reply('masih ada job jalan — /cancel dulu.');
  const kind = ctx.match[1];
  const value = ctx.match[2];
  const n = deleteAccounts({ [kind]: value });
  await ctx.editMessageText(`dihapus ${n} akun dengan ${kind}=${value}.`);
});

bot.callbackQuery('menu:wipe', async ctx => {
  await ctx.answerCallbackQuery();
  if (jobs.register || jobs.check) {
    return ctx.reply('masih ada job jalan. /cancel dulu, baru hapus.');
  }
  await ctx.reply(wipePrompt(), { reply_markup: wipeKb() });
});

/* ------------------------------------------------------------------ */
/* proxy                                                               */
/* ------------------------------------------------------------------ */

bot.command('proxy', async ctx => {
  const arg = ctx.match?.trim();
  if (arg === 'clear') {
    proxyPool.clear();
    setSetting('proxy_list', '');
    return ctx.reply('proxy dihapus — sekarang direct');
  }
  if (arg) {
    // accept newline/comma separated list
    const list = proxyPool.replace(arg);
    setSetting('proxy_list', list.join(','));
    return ctx.reply(`proxy diset: ${list.length} entri\n\n${list.map(p => ' ' + p.replace(/:[^:@/]+@/, ':***@')).join('\n')}`);
  }
  const list = proxyPool.list.map(p => p.replace(/:[^:@/]+@/, ':***@')).join('\n') || 'direct (tanpa proxy)';
  await ctx.reply(
    `proxy (${proxyPool.size}):\n${list}\n\natur:\n/proxy http://host:port\n/proxy socks5://user:pass@host:port\n/proxy clear`,
    { reply_markup: new InlineKeyboard().text('Settings', 'menu:settings') }
  );
});

/* ------------------------------------------------------------------ */
/* free-text handler: wizards + one-line account entry                 */
/* ------------------------------------------------------------------ */

bot.on('message:text', async ctx => {
  const text = ctx.message.text.trim();
  if (text.startsWith('/')) return;

  const st = stateOf(ctx.chat.id);

  // settings wizard
  if (st.flow?.name === 'setting') {
    const { key } = st.flow;
    st.flow = null;
    try {
      const v = setSetting(key, text);
      if (key === 'proxy_list') proxyPool.replace(v);
      if (key === 'password_list') resetPasswordSeq();
      await ctx.reply(`${SETTING_LABELS[key]} disimpan: ${maskValue(key, v)}\n\n${settingsText()}`, {
        reply_markup: settingsKb(),
      });
    } catch (e) {
      await ctx.reply(`gagal simpan: ${e.message}`);
    }
    return;
  }

  // register wizard: count
  if (st.flow?.name === 'register' && st.flow.step === 'count') {
    const n = Number(text);
    if (!Number.isFinite(n) || n < 1 || n > 500) return ctx.reply('kirim angka 1-500');
    st.flow = { name: 'register', step: 'threads', count: Math.trunc(n) };
    const k = new InlineKeyboard();
    for (const t of [1, 2, 4, 8]) k.text(`${t} thread`, `wiz:threads:${t}`).row();
    k.text('batal', 'wiz:cancel');
    return ctx.reply(`${Math.trunc(n)} akun. berapa thread?`, { reply_markup: k });
  }

  // awaiting a file for check
  if (st.flow?.name === 'checkfile') {
    st.flow = null;
    const parsed = parseList(text);
    if (!parsed.accounts.length) return ctx.reply('tidak ada akun valid di teks itu');
    return startCheck(ctx, parsed.accounts);
  }

  // plain "email|password" line(s) = quick add
  const parsed = parseList(text);
  if (parsed.accounts.length) {
    const r = importAccounts(parsed.accounts);
    return ctx.reply(`tersimpan — baru=${r.added} update=${r.updated}`);
  }

  await ctx.reply('tidak kumengerti. /help untuk daftar perintah.');
});

bot.command('batal', async ctx => {
  stateOf(ctx.chat.id).flow = null;
  await ctx.reply('dibatalkan');
});

/* ------------------------------------------------------------------ */
/* menu callbacks                                                      */
/* ------------------------------------------------------------------ */

bot.callbackQuery('menu:settings', async ctx => {
  await ctx.answerCallbackQuery();
  await ctx.reply(settingsText(), { reply_markup: settingsKb() });
});

bot.callbackQuery('menu:list', async ctx => {
  await ctx.answerCallbackQuery();
  await ctx.reply(
    listAccounts(25)
      .map(a => `${a.email}\n  ${a.status} · plan=${a.plan ?? '-'}`)
      .join('\n')
      .slice(0, 3900) || 'kosong'
  );
});

bot.callbackQuery('menu:stat', async ctx => {
  await ctx.answerCallbackQuery();
  const s = statAccounts();
  await ctx.reply(s.length ? s.map(x => `${x.status}: ${x.n}`).join('\n') : 'kosong');
});

bot.callbackQuery('menu:proxy', async ctx => {
  await ctx.answerCallbackQuery();
  const list = proxyPool.list.map(p => p.replace(/:[^:@/]+@/, ':***@')).join('\n') || 'direct';
  await ctx.reply(`proxy (${proxyPool.size}):\n${list}`);
});

bot.callbackQuery('menu:status', async ctx => {
  await ctx.answerCallbackQuery();
  const r = jobs.register;
  if (r) {
    const secs = Math.round((Date.now() - r.started) / 1000);
    return ctx.reply(`register: ${r.ok} ok / ${r.failed} gagal dari ${r.count} — ${secs}s`);
  }
  await ctx.reply('idle');
});

bot.callbackQuery('menu:export', async ctx => {
  await ctx.answerCallbackQuery();
  const rows = exportsForFile();
  if (!rows.length) return ctx.reply('tidak ada akun');
  const body = rows.map(a => `${a.email}|${a.password}`).join('\n') + '\n';
  await ctx.replyWithDocument(new InputFile(Buffer.from(body, 'utf8'), 'accounts-pipe.txt'), {
    caption: `${rows.length} akun · email|password`,
  });
});

bot.callbackQuery('menu:check', async ctx => {
  await ctx.answerCallbackQuery();
  const k = new InlineKeyboard()
    .text('Semua akun', 'chk:all')
    .row()
    .text('20 terakhir', 'chk:20')
    .row()
    .text('Kirim file txt', 'chk:file');
  await ctx.reply('cek akun mana?', { reply_markup: k });
});

bot.callbackQuery('menu:register', async ctx => {
  await ctx.answerCallbackQuery();
  const st = stateOf(ctx.chat.id);
  st.flow = { name: 'register', step: 'count' };
  const k = new InlineKeyboard();
  for (const n of [1, 5, 10, 25, 50]) k.text(String(n), `wiz:count:${n}`).row();
  k.text('batal', 'wiz:cancel');
  await ctx.reply(`mau berapa akun?`, { reply_markup: k });
});

/* ------------------------------------------------------------------ */

bot.catch(err => console.error('bot error:', err.message));

try {
  await bot.start({
    onStart: me => console.log(`telegram bot @${me.username} siap`),
  });
} catch (err) {
  const desc = err?.description || err?.message || String(err);
  if (/unauthori[sz]ed/i.test(desc)) {
    console.error('TG_TOKEN ditolak Telegram. Cek token dari @BotFather.');
  } else if (/not found|404/i.test(desc)) {
    console.error('TG_TOKEN tidak valid (bot tidak ditemukan).');
  } else {
    console.error('gagal start bot:', desc);
  }
  process.exit(1);
}
