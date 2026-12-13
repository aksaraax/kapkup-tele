import { fetch as uFetch } from 'undici';
import config from './config.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** emailqu.com API client — temporary inbox provider. */
export class EmailquClient {
  constructor({ base = config.emailqu.base, proxyDispatcher = null } = {}) {
    this.base = base.replace(/\/$/, '');
    this.dispatcher = proxyDispatcher;
  }

  async #req(path, { method = 'GET', body, headers = {} } = {}) {
    const opts = {
      method,
      headers: {
        accept: 'application/json',
        'user-agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
          '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        ...headers,
      },
      body,
      signal: AbortSignal.timeout(30000),
    };
    if (this.dispatcher) opts.dispatcher = this.dispatcher;
    const res = await uFetch(this.base + path, opts);
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return { success: false, _raw: text };
    }
  }

  /** Available domains (public list may be empty; /random always works). */
  async domains() {
    const r = await this.#req('/api/domains');
    return r?.domains?.map(d => d.domain) ?? [];
  }

  /** Random verified domain from the pool. */
  async randomDomain() {
    const r = await this.#req('/api/domains/random');
    const d = r?.domains?.[0];
    return d ? d.domain : null;
  }

  async randomUsername() {
    const r = await this.#req('/api/random-username');
    return r?.username ?? null;
  }

  /** Build an address, honouring EMAILQU_DOMAINS override (custom domain). */
  async newAddress({ domain = null, local = null } = {}) {
    const dom = domain || config.emailqu.customDomains[0] || (await this.randomDomain());
    if (!dom) throw new Error('emailqu: no domain available');
    const name = local || (await this.randomUsername()) || `u${Date.now().toString(36)}`;
    return `${name}@${dom}`;
  }

  /** Fetch inbox for an address. */
  async inbox(address, limit = 20) {
    const r = await this.#req(`/api/public/emails/${encodeURIComponent(address)}?limit=${limit}`);
    return r?.emails ?? [];
  }

  async verifyDomain(domain) {
    return this.#req(`/api/domain/verify/${encodeURIComponent(domain)}`);
  }

  /**
   * Poll inbox until a predicate matches.
   * pred(email) -> extract value or falsy
   *
   * Uses an adaptive interval: the verification mail usually lands within a
   * few seconds, so the first checks are fast and later ones back off to
   * `intervalMs`. A fixed slow interval wastes up to `intervalMs` per account.
   */
  async waitFor(address, pred, { intervalMs = config.emailqu.pollIntervalMs, timeoutMs = config.emailqu.pollTimeoutMs, fastMs = 600, since = 0 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let seenIds = new Set();
    let attempt = 0;
    while (Date.now() < deadline) {
      let emails = [];
      try {
        emails = await this.inbox(address, 20);
      } catch {
        emails = [];
      }
      for (const m of emails) {
        const id = m.id ?? m._id ?? m.created_at ?? JSON.stringify(m).slice(0, 64);
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const hit = pred(m);
        if (hit) return hit;
      }
      // 600ms, 900ms, 1200ms, ... then hold at intervalMs
      const wait = Math.min(intervalMs, fastMs + attempt * 300);
      attempt++;
      await sleep(wait);
    }
    return null;
  }
}

/** Extract a numeric verification code from an email body. */
export function extractCode(email) {
  const body = [
    email?.subject,
    email?.text,
    email?.body,
    email?.body_text,
    email?.html,
    email?.body_html,
    typeof email?.content === 'string' ? email.content : '',
  ]
    .filter(Boolean)
    .join('\n');

  // CapCut codes are 6 digits, usually called out explicitly
  const explicit = body.match(/(?:code|kode|verification)[^0-9]{0,40}(\d{6})/i);
  if (explicit) return explicit[1];

  const all = body.match(/\b(\d{6})\b/g);
  if (all?.length) return all[0];
  const any = body.match(/\b(\d{4,8})\b/);
  return any ? any[1] : null;
}
