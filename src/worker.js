import config from './config.js';
import { CapCutClient } from './capcut.js';
import { CookieJar } from './http.js';
import { EmailquClient, extractCode } from './emailqu.js';
import { genPassword, newRun, endRun, updateAccount, saveAccount } from './db.js';
import { proxyPool } from './proxy.js';
import { getSetting, domainList, nextPassword } from './settings.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Domains the client refuses before touching the network. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export class Worker {
  constructor(id, { onEvent = () => {} } = {}) {
    this.id = id;
    this.proxy = proxyPool.byIndex(id);
    this.onEvent = onEvent;
    this.email = new EmailquClient();
    this.client = new CapCutClient({ proxy: this.proxy });
    this.stats = { ok: 0, failed: 0 };
  }

  log(level, msg, extra = {}) {
    this.onEvent({ thread: this.id, level, msg, ...extra, ts: Date.now() });
  }

  /**
   * Pull work until the shared counter is exhausted.
   *
   * A per-worker quota (Math.ceil(total/threads)) overshoots whenever the
   * total is not divisible by the thread count, so all workers share one
   * counter instead: exactly `total` attempts happen, however uneven the
   * per-thread split becomes.
   *
   * @param {{take: () => number|null, shouldStop?: () => boolean}} slot
   */
  async run(slot, shouldStop = () => false, { pipeline = 0 } = {}) {
    if (pipeline > 1) return this.#runPipelined(slot, shouldStop, pipeline);

    for (;;) {
      if (shouldStop()) {
        this.log('info', 'dihentikan oleh user');
        break;
      }
      const idx = slot.take();
      if (idx === null) break;

      let res;
      try {
        res = await this.registerOne();
      } catch (e) {
        res = { ok: false, message: e?.message || String(e) };
      }
      if (res.ok) this.stats.ok++;
      else this.stats.failed++;
      this.log(res.ok ? 'ok' : 'fail', res.email ?? '-', {
        code: res.error_code,
        detail: res.message,
        index: idx,
      });
      const delay = getSetting('delay_ms');
      if (delay) await sleep(delay);
    }
    return this.stats;
  }

  /**
   * Pipelined register: keep up to `width` accounts in flight per worker.
   *
   * The mail wait (~5s of the ~8s pipeline) is pure dead time — the socket is
   * idle and the event loop has nothing to do for this account. Overlapping
   * several accounts per worker fills that gap, so throughput rises without
   * adding threads or hitting the API harder per account.
   */
  async #runPipelined(slot, shouldStop, width) {
    const inflight = new Set(); // Set<Promise<result>>

    const count = () => inflight.size;

    const track = (p, email) => {
      const wrapped = p
        .then(res => {
          if (res?.ok) this.stats.ok++;
          else this.stats.failed++;
          this.log(res?.ok ? 'ok' : 'fail', res?.email ?? email ?? '-', {
            code: res?.error_code,
            detail: res?.message,
          });
          return res;
        })
        .catch(e => {
          this.stats.failed++;
          this.log('fail', e?.email ?? email ?? '-', { detail: e?.message, code: e?.error_code });
          return { ok: false, email: e?.email ?? email ?? '-', password: e?.password, message: e?.message };
        })
        .finally(() => {
          inflight.delete(wrapped);
        });
      inflight.add(wrapped);
      return wrapped;
    };

    const launch = async () => {
      const idx = slot.take();
      if (idx === null) return false;
      // Each concurrent signup owns its cookie jar; a shared jar mixes sessions.
      const client = new CapCutClient({ proxy: this.proxy });
      try {
        const ctx = await this.beginRegister(client);
        track(
          this.finishRegister(ctx).finally(() => {
            try {
              client.close();
            } catch {
              /* ignore */
            }
          }),
          ctx.email
        );
      } catch (e) {
        try {
          client.close();
        } catch {
          /* ignore */
        }
        this.stats.failed++;
        this.log('fail', e?.email ?? '-', { detail: e?.message, code: e?.error_code });
      }
      return true;
    };

    // prime the window
    while (count() < width && !shouldStop()) {
      const more = await launch();
      if (!more) break;
    }

    // drain: whenever one finishes, start the next
    while (inflight.size) {
      await Promise.race([...inflight.values()]);
      if (shouldStop()) {
        this.log('info', 'dihentikan oleh user');
        break;
      }
      while (count() < width) {
        const more = await launch();
        if (!more) break;
      }
    }

    // let anything still running settle so stats are complete
    await Promise.allSettled([...inflight.values()]);
    return this.stats;
  }

  /** Full single-account registration pipeline. */
  async registerOne() {
    return this.#registerFlow().then(r => r);
  }

  /**
   * Phase A: claim an address, seed the session, request the code.
   * Returns everything needed to finish later, without waiting for the mail.
   */
  async beginRegister(client = this.client) {
    const custom = domainList()[0] || null;
    const email = await this.email.newAddress({ domain: custom });
    if (!EMAIL_RE.test(email)) throw new Error(`bad address: ${email}`);
    const password = nextPassword();
    const domain = email.split('@')[1];

    saveAccount({ email, password, domain, proxy: this.proxy, status: 'pending' });
    this.log('info', `registering ${email}`, { proxy: this.proxy ? 'proxy' : 'direct' });

    await client.bootstrap();
    const r = await client.sendCode(email, { type: 1, password });
    const code = CapCutClient.codeOf(r);
    const ticket = r?.data?.data?.email_ticket ?? null;

    if (code !== 0) {
      const msg = CapCutClient.msgOf(r);
      updateAccount(email, { status: 'failed', error_code: code, message: msg });
      throw Object.assign(new Error(msg), { email, password, error_code: code, alreadyLogged: true });
    }

    return { email, password, ticket, client };
  }

  /**
   * Phase B: await the emailed code, then finish the signup.
   * This is where the 5s of dead waiting lives, so callers pipeline it.
   */
  async finishRegister({ email, password, ticket, client = this.client }) {
    const mail = await this.email.waitFor(email, m => {
      const found = extractCode(m);
      return found ? { code: found, subject: m.subject ?? '' } : null;
    });

    if (!mail) {
      updateAccount(email, { status: 'failed', error_code: -1, message: 'verification email timeout' });
      return { ok: false, email, password, error_code: -1, message: 'verification email timeout' };
    }

    let r = await client.register({ email, password, code: mail.code, emailTicket: ticket });
    let code = CapCutClient.codeOf(r);
    const data = r?.data?.data;

    if (code !== 0 && !data?.user_id && !data?.user_id_str) {
      const msg = CapCutClient.msgOf(r);
      updateAccount(email, { status: 'failed', error_code: code, message: msg });
      return { ok: false, email, password, error_code: code, message: msg };
    }

    const userId = data?.user_id_str || data?.user_id || null;
    await client.updateBirthday('1995-06-15').catch(() => {});

    const check = await client.checkSession();
    const plan = summarizePlan(check.subscription);
    const expire = planExpiry(check.subscription);
    const days = daysLeft(expire);

    updateAccount(email, {
      status: check.loggedIn ? 'logged_in' : 'registered',
      error_code: 0,
      message: null,
      user_id: userId,
      plan,
      plan_expire: expire,
      plan_days: days,
      plan_raw: check.subscription ? JSON.stringify(check.subscription).slice(0, 4000) : null,
      cookies: client.cookies,
    });

    return {
      ok: true,
      email,
      password,
      user_id: userId,
      logged_in: check.loggedIn,
      plan,
      plan_expire: expire,
      plan_days: days,
    };
  }

  async #registerFlow() {
    // 1. fresh identity + session
    const custom = domainList()[0] || null;
    const email = await this.email.newAddress({ domain: custom });
    if (!EMAIL_RE.test(email)) throw new Error(`bad address: ${email}`);
    const password = nextPassword();
    const domain = email.split('@')[1];

    saveAccount({ email, password, domain, proxy: this.proxy, status: 'pending' });
    this.log('info', `registering ${email}`, { proxy: this.proxy ? 'proxy' : 'direct' });

    // 2. seed session cookies, then request code (type=1 requires the password)
    await this.client.bootstrap();
    let r = await this.client.sendCode(email, { type: 1, password });
    let code = CapCutClient.codeOf(r);
    const ticket = r?.data?.data?.email_ticket ?? null;
    if (code !== 0) {
      updateAccount(email, { status: 'failed', error_code: code, message: CapCutClient.msgOf(r) });
      return { ok: false, email, error_code: code, message: CapCutClient.msgOf(r) };
    }

    // 3. wait for the email
    const mail = await this.email.waitFor(email, m => {
      const found = extractCode(m);
      return found ? { code: found, subject: m.subject ?? '' } : null;
    });

    if (!mail) {
      updateAccount(email, { status: 'failed', error_code: -1, message: 'verification email timeout' });
      return { ok: false, email, error_code: -1, message: 'verification email timeout' };
    }

    // 4. register
    r = await this.client.register({ email, password, code: mail.code, emailTicket: ticket });
    code = CapCutClient.codeOf(r);
    const data = r?.data?.data;

    if (code !== 0 && !data?.user_id && !data?.user_id_str) {
      updateAccount(email, { status: 'failed', error_code: code, message: CapCutClient.msgOf(r) });
      return { ok: false, email, error_code: code, message: CapCutClient.msgOf(r) };
    }

    const userId = data?.user_id_str || data?.user_id || null;

    // 5. birthday gate
    await this.client.updateBirthday('1995-06-15').catch(() => {});

    // 6. verify session + plan
    const check = await this.client.checkSession();
    const plan = summarizePlan(check.subscription);
    const expire = planExpiry(check.subscription);
    const days = daysLeft(expire);

    updateAccount(email, {
      status: check.loggedIn ? 'logged_in' : 'registered',
      error_code: 0,
      message: null,
      user_id: userId,
      plan,
      plan_expire: expire,
      plan_days: days,
      plan_raw: check.subscription ? JSON.stringify(check.subscription).slice(0, 4000) : null,
      cookies: this.client.cookies,
    });

    return {
      ok: true,
      email,
      password,
      user_id: userId,
      logged_in: check.loggedIn,
      plan,
      plan_expire: expire,
      plan_days: days,
    };
  }

  /** Login-check an existing account (no registration). */
  async checkOne(email, password) {
    const r = await this.client.login(email, password);
    const code = CapCutClient.codeOf(r);
    if (code !== 0) {
      updateAccount(email, { status: 'failed', error_code: code, message: CapCutClient.msgOf(r) });
      return { ok: false, email, password, error_code: code, message: CapCutClient.msgOf(r) };
    }
    await this.client.updateBirthday('1995-06-15').catch(() => {});
    const check = await this.client.checkSession();
    const plan = summarizePlan(check.subscription);
    const expire = planExpiry(check.subscription);
    const days = daysLeft(expire);
    updateAccount(email, {
      status: check.loggedIn ? 'logged_in' : 'registered',
      error_code: 0,
      message: null,
      plan,
      plan_expire: expire,
      plan_days: days,
      plan_raw: check.subscription ? JSON.stringify(check.subscription).slice(0, 4000) : null,
      cookies: this.client.cookies,
    });
    return { ok: true, email, password, plan, plan_expire: expire, plan_days: days, logged_in: check.loggedIn, user: check.user };
  }
}

/**
 * Pull the subscription end timestamp out of any shape CapCut returns.
 * Returns epoch seconds, or null when the payload carries no date at all
 * (the normal case for a free account).
 */
export function planExpiry(sub) {
  if (!sub) return null;
  const seen = new Set();
  const candidates = [];

  const KEYS = [
    'expire_time', 'expire_at', 'expire', 'expired_at', 'expires_at', 'expiry',
    'end_time', 'end_at', 'end_date', 'valid_end', 'valid_end_time',
    'valid_time', 'valid_until', 'effective_end', 'period_end', 'expire_ts',
    'subscription_end_time', 'vip_end_time', 'deadline',
  ];

  const walk = (node, depth) => {
    if (!node || depth > 6) return;
    if (Array.isArray(node)) {
      for (const x of node) walk(x, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);

    for (const [k, v] of Object.entries(node)) {
      if (KEYS.includes(k.toLowerCase()) && v != null && v !== '' && v !== 0) {
        candidates.push(v);
      }
      if (v && typeof v === 'object') walk(v, depth + 1);
    }
  };

  walk(sub, 0);

  const asEpoch = v => {
    if (typeof v === 'number' && Number.isFinite(v)) {
      if (v > 1e12) return Math.floor(v / 1000);
      if (v > 1e9) return Math.floor(v);
      return null;
    }
    if (typeof v === 'string') {
      if (/^\d{10,13}$/.test(v.trim())) return asEpoch(Number(v.trim()));
      const t = Date.parse(v);
      if (!Number.isNaN(t)) return Math.floor(t / 1000);
    }
    return null;
  };

  const epochs = candidates.map(asEpoch).filter(x => x && x > 1600000000);
  if (!epochs.length) return null;
  return Math.max(...epochs);
}

/** Whole days left until `epoch`, floored, never negative. null when unknown. */
export function daysLeft(epoch) {
  if (!epoch) return null;
  const ms = epoch * 1000 - Date.now();
  if (ms <= 0) return 0;
  return Math.floor(ms / 86400000);
}

/** Compact plan label from the user_info subscription payload. */
export function summarizePlan(sub) {
  if (!sub) return 'unknown';
  // A bare string/number carries no plan structure; calling it "free" would
  // be a guess, so report it as unknown instead.
  if (typeof sub !== 'object') return 'unknown';
  if (typeof sub.plan === 'string' && sub.plan) return sub.plan;
  const d = sub?.data ?? sub;
  if (d?.subscribe_info?.flag === true) return 'pro';
  if (d?.subscribe_info && d.subscribe_info.flag === false) return 'free';
  const list = d?.subscription_info ?? d?.subscriptions ?? d?.benefits ?? [];
  const arr = Array.isArray(list) ? list : Object.values(list);
  if (!arr.length) return 'free';
  const now = Date.now() / 1000;
  const active = arr.filter(
    x => x && (x.is_valid || x.status === 1 || (x.expire_time && x.expire_time > now)),
  );
  if (!active.length) return 'free';
  return active.map(x => x.plan_name || x.product_name || x.benefit_type || 'pro').join(',');
}

/**
 * Spawn `threads` workers that pull from one shared queue of `count` slots.
 *
 * JavaScript is single-threaded, so this is concurrency, not parallelism:
 * each worker awaits its own HTTP round-trips while the others progress.
 * `take()` runs synchronously between awaits, so no two workers can claim
 * the same slot.
 */
export async function runPool({ threads, count, mode = 'register', onEvent, shouldStop, pipeline } = {}) {
  const th = Math.max(1, Number(threads ?? getSetting('threads')) || 1);
  const cnt = Math.max(0, Number(count ?? getSetting('count')) || 0);
  // How many accounts one worker keeps in flight. 1 = old sequential behaviour.
  const width = Math.max(1, Number(pipeline ?? getSetting('pipeline') ?? 1) || 1);
  const runId = newRun(mode, th, cnt);

  // Shared work counter — exactly `cnt` slots exist.
  let next = 0;
  let taken = 0;
  const slot = {
    take: () => {
      if (next >= cnt) return null;
      const idx = next++;
      taken++;
      return idx;
    },
    get taken() {
      return taken;
    },
  };

  // Never spawn more workers than there is work for.
  const workerCount = Math.min(th, cnt) || 0;
  if (!workerCount) {
    endRun(runId, 0, 0);
    return { runId, ok: 0, failed: 0, threads: th, per: 0, results: [] };
  }

  const workers = Array.from({ length: workerCount }, (_, i) =>
    new Worker(i, { onEvent: e => onEvent?.(e) })
  );

  const settled = await Promise.all(
    workers.map(async w => {
      try {
        return await w.run(slot, shouldStop, { pipeline: width });
      } finally {
        w.client.close();
      }
    })
  );

  const ok = settled.reduce((a, s) => a + (s.ok || 0), 0);
  const failed = settled.reduce((a, s) => a + (s.failed || 0), 0);
  endRun(runId, ok, failed);

  return { runId, ok, failed, threads: workerCount, per: cnt / workerCount, results: [] };
}

/** Check a batch of existing accounts across threads. */
export async function checkPool(accounts, { threads, onEvent, shouldStop = () => false } = {}) {
  const th = Number(threads ?? getSetting('threads'));
  const runId = newRun('check', th, accounts.length);
  const results = [];

  if (!accounts.length) {
    endRun(runId, 0, 0);
    return { runId, ok: 0, failed: 0, results };
  }

  // Shared cursor: `accounts` is only ever read, never mutated, so the
  // caller's array stays intact after the run.
  let next = 0;
  const workerCount = Math.min(th, accounts.length);

  await Promise.all(
    Array.from({ length: workerCount }, async (_, i) => {
      const w = new Worker(i, { onEvent });
      try {
        for (;;) {
          if (shouldStop()) break;
          if (next >= accounts.length) break;
          const acc = accounts[next++];
          try {
            const r = await w.checkOne(acc.email, acc.password);
            results.push(r);
            w.stats[r.ok ? 'ok' : 'failed']++;
            w.log(r.ok ? 'ok' : 'fail', acc.email, {
              plan: r.plan ?? null,
              plan_days: r.plan_days ?? null,
              detail: r.message ?? null,
            });
          } catch (e) {
            results.push({ ok: false, email: acc.email, password: acc.password, message: e.message });
            w.stats.failed++;
            w.log('fail', acc.email, { detail: e.message });
          }
          const delay = getSetting('delay_ms');
          if (delay) await sleep(delay);
        }
      } finally {
        w.client.close();
      }
    })
  );

  const ok = results.filter(r => r.ok).length;
  endRun(runId, ok, results.length - ok);
  return { runId, ok, failed: results.length - ok, results };
}
