import { readFileSync } from 'node:fs';
import config from './config.js';

/** Rotating proxy pool. Returns null when empty (direct connection). */
export class ProxyPool {
  constructor(opts = config.proxy) {
    this.list = [];
    this.idx = 0;
    this.rotate = opts.rotate !== false;

    const inline = (opts.list || '').split(/[\n,]/).map(s => s.trim()).filter(Boolean);
    this.list.push(...inline);

    if (opts.file) {
      try {
        const raw = readFileSync(opts.file, 'utf8');
        this.list.push(
          ...raw.split(/[\n,]/).map(s => s.trim()).filter(l => l && !l.startsWith('#'))
        );
      } catch {
        /* proxy file missing -> run direct */
      }
    }
    // de-dupe
    this.list = [...new Set(this.list)];
  }

  get size() {
    return this.list.length;
  }

  /** Next proxy url or null. */
  next() {
    if (!this.list.length) return null;
    if (!this.rotate) return this.list[0];
    const url = this.list[this.idx % this.list.length];
    this.idx++;
    return url;
  }

  /** Deterministic pick so one worker sticks to one exit ip. */
  byIndex(i) {
    if (!this.list.length) return null;
    return this.list[i % this.list.length];
  }

  /** Replace the pool at runtime (from bot settings). */
  replace(list) {
    const arr = Array.isArray(list) ? list : String(list || '').split(/[\n,]/);
    this.list = [...new Set(arr.map(s => String(s).trim()).filter(Boolean))];
    this.idx = 0;
    return this.list;
  }

  /** Add entries without dropping existing ones. */
  add(list) {
    const arr = Array.isArray(list) ? list : String(list || '').split(/[\n,]/);
    for (const p of arr.map(s => String(s).trim()).filter(Boolean)) {
      if (!this.list.includes(p)) this.list.push(p);
    }
    return this.list;
  }

  clear() {
    this.list = [];
    this.idx = 0;
    return this.list;
  }
}

export const proxyPool = new ProxyPool();
