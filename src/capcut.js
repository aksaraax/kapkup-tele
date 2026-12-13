import config from './config.js';
import { HttpClient } from './http.js';
import { fetch as uFetch } from 'undici';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * CapCut passport client.
 * All endpoints verified live against www.capcut.com (form-encoded bodies).
 */
export class CapCutClient {
  constructor({ proxy = null, jar } = {}) {
    this.http = new HttpClient({ proxy, jar });
    this.cfg = config.capcut;
  }

  close() {
    this.http.close();
  }

  get cookies() {
    return this.http.jar.toJSON();
  }

  #p(path) {
    return this.cfg.host + path;
  }

  /**
   * Seed the session with the cookies CapCut expects:
   * ttwid (union register) + passport_csrf_token (from any passport hit).
   */
  async bootstrap() {
    if (!this.http.jar.get('ttwid')) {
      try {
        const r = await uFetch('https://ttwid-normal-sg.capcutapi.com/ttwid/union/register/', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'user-agent': UA },
          body: JSON.stringify({
            region: 'sg',
            aid: Number(this.cfg.aid),
            service: 'www.capcut.com',
            needFid: false,
            union: true,
            unionHost: 'https://www.capcut.com',
          }),
          dispatcher: this.http.dispatcher,
          signal: AbortSignal.timeout(20000),
        });
        this.http.jar.setFromResponse(r);
      } catch {
        /* ttwid optional-ish; continue */
      }
    }
    if (!this.http.jar.get('passport_csrf_token')) {
      await this.http
        .request(this.#p('/passport/web/account/info/'), { method: 'GET', sign: true })
        .catch(() => {});
    }
    return this.http.jar.toJSON();
  }

  /** CSRF headers required by register/login mutations. */
  #csrf() {
    const t = this.http.jar.get('passport_csrf_token');
    return t ? { 'x-tt-passport-csrf-token': t, 'x-csrf-token': t } : {};
  }

  /** Headers the commerce session sends (see editor bundle `useCommerceApi`). */
  #commerce() {
    const webId = this.http.jar.get('_tea_web_id') || '';
    const h = {
      appid: this.cfg.aid,
      pf: this.cfg.pf,
      appvr: this.cfg.appvr,
      tdid: '0',
      'sign-ver': '1',
      'app-sdk-version': this.cfg.sdkVersion,
    };
    if (webId) h.web_id = webId;
    if (this.cfg.loc) h.loc = this.cfg.loc;
    if (this.cfg.lan) h.lan = this.cfg.lan;
    return h;
  }

  /** error_code from passport envelope, or 0 on success. */
  static codeOf(r) {
    return r?.data?.data?.error_code ?? 0;
  }

  static msgOf(r) {
    return r?.data?.data?.description ?? r?.data?.message ?? 'unknown';
  }

  /** Send email verification code. type: 1=signup (requires password), 2=reset */
  async sendCode(email, { type = 1, password, code } = {}) {
    const body = { email, type: String(type), aid: this.cfg.aid };
    if (password) body.password = password;
    if (code) body.code = code;
    return this.http.request(this.#p('/passport/web/email/send_code'), {
      method: 'POST',
      form: true,
      body,
      sign: true,
    });
  }

  /** Verify the emailed code; returns ticket used by register. */
  async verifyCode(email, code) {
    return this.http.request(this.#p('/passport/web/email/register_verify_login'), {
      method: 'POST',
      form: true,
      body: { email, code, aid: this.cfg.aid },
      sign: true,
    });
  }

  /**
   * Full signup: send code (type=1 needs password) → poll inbox → register.
   * Returns { ok, email, password, user_id, email_ticket, plan, logged_in }
   */

  /** Payload must mirror the SDK exactly: extra fields trigger risk block (1204). */
  async register({ email, password, code, emailTicket, invitedCode }) {
    const body = {
      email,
      password,
      code,
      aid: this.cfg.aid,
      type: '1',
    };
    if (emailTicket) body.ticket = emailTicket;
    if (invitedCode) body.invited_code = invitedCode;
    return this.http.request(this.#p('/passport/web/email/register_verify_login'), {
      method: 'POST',
      form: true,
      body,
      headers: this.#csrf(),
      sign: true,
    });
  }

  /** Email + password login. */
  async login(email, password) {
    return this.http.request(this.#p('/passport/web/email/login'), {
      method: 'POST',
      form: true,
      body: { email, password, aid: this.cfg.aid, type: '1' },
      headers: this.#csrf(),
      sign: true,
    });
  }

  /** Session validator — returns account payload when logged in. */
  async accountInfo() {
    return this.http.request(this.#p('/passport/web/account/info/'), {
      method: 'GET',
      sign: true,
    });
  }

  /** Age gate / birthday update required after first login. */
  async updateBirthday(birthday) {
    return this.http.request(this.#p('/lv/v1/user/update'), {
      method: 'POST',
      json: true,
      body: { age_gate_birthday: birthday },
      sign: true,
      headers: { 'content-type': 'application/json' },
    });
  }

  /** Basic user profile (plan flag lives here: data.subscribe_info.flag). */
  async userInfo() {
    return this.http.request(this.#p('/lv/v1/user/web/user_info'), {
      method: 'POST',
      form: true,
      body: { aid: this.cfg.aid },
      sign: true,
    });
  }

  /**
   * Real subscription payload incl. expiry — commerce session only.
   * POST /commerce/v1/subscription/user_info needs a JSON body (form is rejected
   * with ret 34010105 "login error"). Reply carries plaintext data plus a signed
   * `response` mirror; we read `data` and fall back to `response`.
   */
  async commerceUserInfo({ fromDb = true } = {}) {
    const host = this.cfg.commerceHost || 'https://commerce-api-sg.capcut.com';
    const res = await this.http.request(host + '/commerce/v1/subscription/user_info', {
      method: 'POST',
      json: true,
      sign: true,
      headers: this.#commerce(),
      body: { aid: Number(this.cfg.aid), scene: 'vip', from_db: fromDb },
    });
    const env = res?.data ?? null;
    const ret = env?.ret;
    let payload = env?.data ?? null;
    if (!payload && typeof env?.response === 'string') {
      try {
        payload = JSON.parse(env.response);
      } catch {
        payload = null;
      }
    }
    if (ret !== '0') return { ok: false, ret, errmsg: env?.errmsg ?? null, raw: env };
    return { ok: true, ret, payload, raw: env };
  }

  /** Plan / subscription status: user_info is authoritative, commerce adds expiry. */
  async subscription() {
    const info = await this.userInfo().catch(() => null);
    const d = info?.data?.data ?? null;
    if (d?.user_info) {
      const flag = d?.subscribe_info?.flag === true;
      const vip = await this.commerceUserInfo().catch((e) => ({ ok: false, errmsg: e.message }));
      const v = vip?.ok ? vip.payload : null;
      const isPro = flag || v?.flag === true;
      return {
        ok: true,
        plan: isPro ? 'pro' : 'free',
        subscribed: isPro,
        vip: v,
        vip_error: vip?.ok ? null : vip?.errmsg ?? null,
        expr_time: v?.end_time ?? null,
        subscribe_info: d.subscribe_info ?? null,
        space_type: d?.space_info?.space_type ?? null,
        raw_space_type: d?.space_info?.raw_space_type ?? null,
        user_id: d.user_info.user_id ?? null,
        nick_name: d.user_info.nick_name ?? null,
        email: d.user_info.email ?? null,
        is_new_user: d.user_info.is_new_user ?? null,
        create_time: d.user_info.create_time ?? null,
      };
    }
    return { ok: false, plan: 'unknown', raw: info?.data ?? null };
  }

  /** Which region this exit ip maps to. */
  async region() {
    return this.http.request(this.#p('/passport/web/region/'), { method: 'GET', sign: true });
  }

  /** One-shot session check: logged in? plus plan summary. */
  async checkSession() {
    const info = await this.accountInfo();
    const code = info?.data?.data?.error_code;
    if (code === 13 || (code && code !== 0)) {
      return { loggedIn: false, code, message: CapCutClient.msgOf(info), raw: info.data };
    }
    const user = info?.data?.data ?? info?.data ?? null;
    const sub = await this.subscription().catch(() => null);
    return { loggedIn: true, user, subscription: sub };
  }
}
