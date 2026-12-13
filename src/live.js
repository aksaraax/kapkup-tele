/**
 * One Telegram message that is edited in place while a long job runs.
 *
 * Editing (not sending new messages) keeps the chat clean during batches of
 * hundreds or thousands of accounts, and stays well inside Telegram's limits
 * as long as callers throttle through tick().
 */

/** ms between edits — comfortably above Telegram's per-chat edit pressure. */
export const LIVE_EDIT_MS = 3000;

/** "████████░░░░" — 12 cells. */
export function progressBar(done, total, width = 12) {
  if (!total) return '░'.repeat(width);
  const ratio = Math.min(1, Math.max(0, done / total));
  const filled = Math.round(ratio * width);
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

/** "45s" / "2m 05s" */
export function elapsed(started) {
  const s = Math.max(0, Math.round((Date.now() - started) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${String(s % 60).padStart(2, '0')}s`;
}

/** Rough ETA from the observed rate; null until enough samples exist. */
export function eta(started, done, total) {
  if (!done || done >= total) return null;
  const s = (Date.now() - started) / 1000;
  if (s < 5) return null;
  const left = Math.round((s / done) * (total - done));
  if (left < 60) return `~${left}s`;
  return `~${Math.floor(left / 60)}m ${String(left % 60).padStart(2, '0')}s`;
}

const MAX_LEN = 3900;

/**
 * @param {object} api   grammy Bot API (needs sendMessage + editMessageText)
 * @param {number|string} chatId
 * @param {() => string} render  builds the current status text
 */
export function liveStatus(api, chatId, render) {
  let messageId = null;
  let last = 0;
  let stopped = false;
  let dirty = false;

  const clamp = s => String(s).slice(0, MAX_LEN);

  async function open(initial) {
    try {
      const m = await api.sendMessage(chatId, clamp(initial ?? render()));
      messageId = m.message_id;
      last = Date.now();
    } catch {
      messageId = null;
    }
    return messageId;
  }

  function tick(force = false) {
    if (stopped || !messageId) return;
    const now = Date.now();
    if (!force) {
      if (now - last < LIVE_EDIT_MS) {
        dirty = true;
        return;
      }
      if (!dirty) return;
    }
    last = now;
    dirty = false;
    api.editMessageText(chatId, messageId, clamp(render())).catch(() => {});
  }

  /** Periodic flush so progress moves even between sparse events. */
  function start(hz = 1000) {
    const iv = setInterval(() => tick(), hz);
    iv.unref?.();
    return () => clearInterval(iv);
  }

  /** Freeze the message; falls back to a fresh send if editing is impossible. */
  async function close(finalText) {
    stopped = true;
    if (!messageId) return;
    const body = clamp(finalText ?? render());
    try {
      await api.editMessageText(chatId, messageId, body);
    } catch {
      await api.sendMessage(chatId, body).catch(() => {});
    }
    messageId = null;
  }

  return { open, tick, start, close, get messageId() { return messageId; } };
}
