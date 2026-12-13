import crypto from 'node:crypto';
import { Agent, ProxyAgent, fetch as uFetch } from 'undici';
import config from './config.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** Minimal cookie jar (per session/account). */
export class CookieJar {
  constructor() {
    this.map = new Map();
  }

  setFromResponse(res) {
    const raw =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : [];
    for (const line of raw) {
      const [pair] = line.split(';');
      const eq = pair.indexOf('=');
      if (eq === -1) continue;
      const k = pair.slice(0, eq).trim();
      const v = pair.slice(eq + 1).trim();
      if (!k) continue;
      // value may already be updated by a later Set-Cookie in same response
      this.map.set(k, v);
    }
  }

  get(name) {
    return this.map.get(name);
  }

  header() {
    return [...this.map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  toJSON() {
    return Object.fromEntries(this.map);
  }
}

/**
 * CapCut request signer.
 * sign = md5("9e2c|<last7ofPath>|<pf>|<appvr>|<unixTime>|<tdid>|11ac")
 */
export function makeSign(pathname, { pf, appvr, tdid = '0', now } = {}) {
  const c = config.capcut;
  const time = now ?? Math.floor(Date.now() / 1000);
  const sign = crypto
    .createHash('md5')
    .update(
      [c.signSalt, pathname.slice(-7), pf ?? c.pf, appvr ?? c.appvr, time, tdid, c.signTail].join('|')
    )
    .digest('hex')
    .toLowerCase();
  return { sign, 'device-time': String(time) };
}

/** Headers shared by every passport/api call. */
export function baseHeaders(extra = {}) {
  const c = config.capcut;
  return {
    'user-agent': UA,
    'accept': 'application/json, text/plain, */*',
    'accept-language': 'en-US,en;q=0.9',
    'appid': c.aid,
    'pf': c.pf,
    'appvr': c.appvr,
    'app-sdk-version': c.sdkVersion,
    'sign-ver': '1',
    'tdid': '0',
    'loc': c.loc,
    'lan': c.lan,
    'store-country-code': 'us',
    'referer': 'https://www.capcut.com/',
    'origin': 'https://www.capcut.com',
    ...extra,
  };
}

/** Build a fetch dispatcher for a proxy url (http/https/socks5). */
function makeDispatcher(proxyUrl) {
  if (!proxyUrl) {
    return new Agent({ connect: { timeout: 15000 }, keepAliveTimeout: 30000 });
  }
  return new ProxyAgent({ uri: proxyUrl, connect: { timeout: 20000 } });
}

/**
 * HTTP client bound to one proxy + one cookie jar.
 * All CapCut calls go through here so signing/cookies stay consistent.
 */
export class HttpClient {
  constructor({ proxy = null, jar = new CookieJar() } = {}) {
    this.proxy = proxy;
    this.jar = jar;
    this.dispatcher = makeDispatcher(proxy);
  }

  close() {
    try {
      this.dispatcher?.close?.();
    } catch {
      /* ignore */
    }
  }

  /** Raw request; auto-attaches cookies and refreshes them from Set-Cookie. */
  async request(url, { method = 'GET', body, headers = {}, sign = false, json = false, form = false } = {}) {
    const u = new URL(url);
    const h = baseHeaders({ ...headers });

    if (this.jar.map.size) h.cookie = this.jar.header();

    if (sign) {
      const c = config.capcut;
      Object.assign(h, makeSign(u.pathname, { pf: h.pf, appvr: h.appvr, tdid: h.tdid }));
    }

    let payload = body;
    if (body && form) {
      h['content-type'] = 'application/x-www-form-urlencoded';
      payload = body instanceof URLSearchParams ? body.toString() : new URLSearchParams(body).toString();
    } else if (body && json) {
      h['content-type'] = 'application/json';
      payload = typeof body === 'string' ? body : JSON.stringify(body);
    }

    const ac = AbortSignal.timeout(config.capcut.timeoutMs);
    const res = await uFetch(u, {
      method,
      headers: h,
      body: method === 'GET' ? undefined : payload,
      dispatcher: this.dispatcher,
      signal: ac,
      redirect: 'follow',
    });

    this.jar.setFromResponse(res);
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { _raw: text };
    }
    return { status: res.status, headers: res.headers, data, text, url: u };
  }
}
