/**
 * The ballistic attack and its messages, put together the way the bot and the
 * replay both run them: the saved state goes in, every message goes through the
 * caller's sender, and what was told is written down.
 */

import { createBallisticAttack } from './ballisticAttack.js';
import { createAttackMessages } from './attackMessages.js';

/** How often a changed state is written, at most. */
const SAVE_MS = 5_000;

/**
 * Whether Kontur's ballistic targets are watched. LIVE_ALERT_TYPES names the
 * per-target pushes a chat may get; a list without `ballistic` switches the
 * targets off and leaves the channel posts.
 */
export const watchesBallistics = (liveAlertTypes) => !liveAlertTypes || liveAlertTypes.includes('ballistic');

/**
 * @param {object} options  what createAttackMessages takes, except `attack` and
 *   `sendTo`, and:
 * @param {object|null} [options.initialState]  what `record` was last given
 * @param {(chatId, text, opts) => Promise<string>} options.send  the sender's
 *   sendTo: `opts.extra` carries what Telegram is told beside the text
 * @param {(chatId) => object} [options.sendExtra]  a chat's own send options
 * @param {(state: object) => void} [options.record]  writes the state down
 * @param {number} [options.gapMs]  quiet time that ends a wave
 */
export function createAttackRuntime({
  initialState = null,
  send,
  sendExtra = () => ({}),
  record = null,
  gapMs,
  now = () => Date.now(),
  log = console,
  ...deps
}) {
  const gap = gapMs === undefined ? {} : { gapMs };
  const attack = createBallisticAttack({ ...gap, now, initialState: initialState?.attack ?? null });
  const messages = createAttackMessages({
    ...deps,
    ...gap,
    attack,
    now,
    log,
    initialState: initialState?.messages ?? null,
    sendTo: (chatId, text, { silent, ...opts }) => send(chatId, text, {
      ...opts,
      extra: { ...sendExtra(chatId), ...(silent ? { disable_notification: true } : {}) },
    }),
  });

  let written = null;
  let timer = null;

  // One file for both: an attack restored without what each chat was told of it
  // would ring everyone again.
  function save() {
    if (!record) return;
    const state = { attack: attack.state(), messages: messages.state() };
    const json = JSON.stringify(state);
    if (json === written) return;
    written = json;
    record(state);
  }

  return {
    attack,
    messages,
    save,

    /** A classified post: the attack hears it and the chats are told at once. */
    hear(post) {
      attack.post(post);
      return messages.check();
    },

    /** The step of this attack a chat was told, for the sender's last check. */
    attackStep(chatId, attackId) {
      const told = messages.stepOf(chatId);
      return told?.attack === attackId ? told.step : null;
    },

    start() {
      messages.start();
      if (timer) return;
      timer = setInterval(save, SAVE_MS);
      timer.unref?.();
    },

    stop() {
      messages.stop();
      clearInterval(timer);
      timer = null;
    },
  };
}
