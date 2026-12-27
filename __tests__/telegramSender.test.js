/**
 * These are unprompted messages: nobody re-asks for a notification they never
 * knew was coming, so a dropped 429 is a notification lost outright.
 */
import { describe, it, expect, vi } from 'vitest';

import {
  createSender,
  retryAfterMs,
  isDeadChatError,
  isNoRightsError,
  isThreadGoneError,
  migratedToChatId,
  DEFAULT_MIN_INTERVAL_MS,
  GROUP_COMMANDS_PER_WINDOW,
  PRIORITY,
} from '../telegramSender.js';

/** Virtual clock: sleep advances time instantly, so pacing is observable. */
function makeClock() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    advance: (ms) => {
      t += ms;
    },
    get time() {
      return t;
    },
  };
}

const flood = (seconds) => {
  const err = new Error('ETELEGRAM: 429 Too Many Requests');
  err.response = { body: { error_code: 429, parameters: { retry_after: seconds } } };
  return err;
};

const blocked = () => {
  const err = new Error('ETELEGRAM: 403 Forbidden');
  err.response = { body: { error_code: 403, description: 'Forbidden: bot was blocked by the user' } };
  return err;
};

const upgraded = (from, to) => {
  const err = new Error('ETELEGRAM: 400 Bad Request: group chat was upgraded to a supergroup chat');
  err.response = {
    body: {
      error_code: 400,
      description: 'Bad Request: group chat was upgraded to a supergroup chat',
      parameters: { migrate_to_chat_id: to },
    },
  };
  return err;
};

const noRights = () => {
  const err = new Error('ETELEGRAM: 400 Bad Request: have no rights to send a message');
  err.response = { body: { error_code: 400, description: 'Bad Request: have no rights to send a message' } };
  return err;
};

const threadGone = () => {
  const err = new Error('ETELEGRAM: 400 Bad Request: message thread not found');
  err.response = { body: { error_code: 400, description: 'Bad Request: message thread not found' } };
  return err;
};

const silence = { warn: () => {}, error: () => {} };

describe('retryAfterMs', () => {
  it('reads retry_after from the shapes clients actually use', () => {
    expect(retryAfterMs(flood(3))).toBe(3000);
    expect(retryAfterMs({ parameters: { retry_after: 2 } })).toBe(2000);
    expect(retryAfterMs({ response: { parameters: { retry_after: 1 } } })).toBe(1000);
    expect(retryAfterMs({ retry_after: 0 })).toBe(0);
  });

  it('returns null when the error is not a flood wait', () => {
    expect(retryAfterMs(new Error('socket hang up'))).toBeNull();
    expect(retryAfterMs(null)).toBeNull();
    expect(retryAfterMs({ response: { body: {} } })).toBeNull();
  });
});

describe('isDeadChatError', () => {
  it('recognises chats that will never accept messages again', () => {
    expect(isDeadChatError(blocked())).toBe(true);
    for (const description of [
      'Forbidden: bot was kicked from the group chat',
      'Bad Request: chat not found',
      'Forbidden: user is deactivated',
    ]) {
      expect(isDeadChatError({ response: { body: { error_code: 403, description } } })).toBe(true);
    }
  });

  it('does not treat transient or unexplained failures as dead chats', () => {
    // Unsubscribing someone by mistake is silent data loss, so this stays narrow.
    expect(isDeadChatError(flood(5))).toBe(false);
    expect(isDeadChatError(new Error('socket hang up'))).toBe(false);
    expect(isDeadChatError({ response: { body: { error_code: 400, description: 'Bad Request: message is too long' } } })).toBe(false);
    expect(isDeadChatError({ response: { body: { error_code: 500, description: 'Internal Server Error' } } })).toBe(false);
  });

  it('an upgraded group or a muted bot is not a dead chat', () => {
    // The upgraded group lives on under a new id; a muted bot may be unmuted
    // tomorrow. Pruning either loses the group's subscriptions for good.
    expect(isDeadChatError(upgraded(-1, -100))).toBe(false);
    expect(isDeadChatError(noRights())).toBe(false);
    expect(isNoRightsError(noRights())).toBe(true);
    expect(migratedToChatId(upgraded(-1, -100))).toBe(-100);
    expect(migratedToChatId(blocked())).toBeNull();
    expect(isThreadGoneError(threadGone())).toBe(true);
    expect(isThreadGoneError(blocked())).toBe(false);
  });
});

describe('createSender', () => {
  it('requires a send function', () => {
    expect(() => createSender()).toThrow('send is required');
  });

  it('delivers every message in order', async () => {
    const clock = makeClock();
    const seen = [];
    const sender = createSender({
      send: async (chatId, text) => seen.push(`${chatId}:${text}`),
      ...clock,
      log: silence,
    });

    const results = await Promise.all([
      sender.sendTo(1, 'a'),
      sender.sendTo(2, 'b'),
      sender.sendTo(3, 'c'),
    ]);

    expect(results).toEqual(['sent', 'sent', 'sent']);
    expect(seen).toEqual(['1:a', '2:b', '3:c']);
  });

  it('paces sends so a fan-out cannot burst past the rate limit', async () => {
    const clock = makeClock();
    const times = [];
    const sender = createSender({
      send: async () => times.push(clock.time),
      ...clock,
      log: silence,
    });

    await Promise.all(Array.from({ length: 5 }, (_, i) => sender.sendTo(i, 'x')));

    expect(times).toHaveLength(5);
    for (let i = 1; i < times.length; i += 1) {
      expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(DEFAULT_MIN_INTERVAL_MS);
    }
  });

  it('waits exactly as long as Telegram asks, then succeeds', async () => {
    const clock = makeClock();
    let attempts = 0;
    const sender = createSender({
      send: async () => {
        attempts += 1;
        if (attempts === 1) throw flood(5);
      },
      ...clock,
      log: silence,
    });

    const before = clock.time;
    await expect(sender.sendTo(1, 'hello')).resolves.toBe('sent');

    expect(attempts).toBe(2);
    expect(clock.time - before).toBeGreaterThanOrEqual(5000);
  });

  it('gives up after maxRetries of transient errors instead of looping forever', async () => {
    const clock = makeClock();
    let attempts = 0;
    const sender = createSender({
      send: async () => {
        attempts += 1;
        throw new Error('socket hang up');
      },
      maxRetries: 2,
      ...clock,
      log: silence,
    });

    await expect(sender.sendTo(1, 'x')).resolves.toBe('failed');
    expect(attempts).toBe(3); // initial + 2 retries
  });

  it('flood-waits do not burn the retry budget — the message still goes out', async () => {
    // During a nationwide fan-out 429s are expected, and these are exactly the
    // messages that must not be dropped after a few dutiful waits.
    const clock = makeClock();
    let attempts = 0;
    const sender = createSender({
      send: async () => {
        attempts += 1;
        if (attempts <= 5) throw flood(1); // more floods than maxRetries
      },
      maxRetries: 2,
      ...clock,
      log: silence,
    });

    await expect(sender.sendTo(1, 'alert')).resolves.toBe('sent');
    expect(attempts).toBe(6);
  });

  it('bounds total flood-wait so one chat cannot wedge the queue forever', async () => {
    const clock = makeClock();
    let attempts = 0;
    const sender = createSender({
      send: async () => {
        attempts += 1;
        throw flood(2);
      },
      maxFloodWaitMs: 5_000,
      ...clock,
      log: silence,
    });

    await expect(sender.sendTo(1, 'x')).resolves.toBe('failed');
    // 2 s per wait against a 5 s budget: waits at 2 s and 4 s, the third would
    // pass 5 s — give up instead of sleeping it.
    expect(attempts).toBe(3);
  });

  it('retries transient errors with backoff', async () => {
    const clock = makeClock();
    let attempts = 0;
    const sender = createSender({
      send: async () => {
        attempts += 1;
        if (attempts < 3) throw new Error('socket hang up');
      },
      ...clock,
      log: silence,
    });

    await expect(sender.sendTo(1, 'x')).resolves.toBe('sent');
    expect(attempts).toBe(3);
  });

  it('drops a dead chat immediately and reports it for pruning', async () => {
    const clock = makeClock();
    const onDeadChat = vi.fn();
    let attempts = 0;
    const sender = createSender({
      send: async () => {
        attempts += 1;
        throw blocked();
      },
      onDeadChat,
      ...clock,
      log: silence,
    });

    await expect(sender.sendTo(42, 'x')).resolves.toBe('dropped');

    expect(attempts).toBe(1); // no point retrying
    expect(onDeadChat).toHaveBeenCalledTimes(1);
    expect(onDeadChat.mock.calls[0][0]).toBe(42);
  });

  it('keeps delivering to everyone else when one chat fails', async () => {
    const clock = makeClock();
    const delivered = [];
    const sender = createSender({
      send: async (chatId) => {
        if (chatId === 2) throw blocked();
        delivered.push(chatId);
      },
      ...clock,
      log: silence,
    });

    const results = await Promise.all([1, 2, 3].map((id) => sender.sendTo(id, 'alert')));

    expect(results).toEqual(['sent', 'dropped', 'sent']);
    expect(delivered).toEqual([1, 3]);
  });

  it('survives an onDeadChat hook that throws', async () => {
    const clock = makeClock();
    const sender = createSender({
      send: async () => {
        throw blocked();
      },
      onDeadChat: () => {
        throw new Error('store exploded');
      },
      ...clock,
      log: silence,
    });

    await expect(sender.sendTo(1, 'x')).resolves.toBe('dropped');
  });

  it('drain() waits for the queue and pending() tracks it', async () => {
    const clock = makeClock();
    const sender = createSender({ send: async () => {}, ...clock, log: silence });

    sender.sendTo(1, 'a');
    sender.sendTo(2, 'b');
    expect(sender.pending()).toBe(2);

    await sender.drain();
    expect(sender.pending()).toBe(0);
  });
});

describe('createSender — per-chat lanes', () => {
  it('a flood-waited chat does not hold up anyone else', async () => {
    // A 429 for one busy group used to stall the whole serial queue, so a
    // missile warning for every other chat left a minute late.
    const clock = makeClock();
    const sentAt = {};
    let floods = 0;
    const sender = createSender({
      send: async (chatId) => {
        if (chatId === 1 && floods === 0) {
          floods += 1;
          throw flood(30);
        }
        sentAt[chatId] = clock.time;
      },
      ...clock,
      log: silence,
    });

    const results = await Promise.all([sender.sendTo(1, 'a'), sender.sendTo(2, 'b')]);

    expect(results).toEqual(['sent', 'sent']);
    expect(sentAt[2]).toBeLessThan(1000);
    expect(sentAt[1]).toBeGreaterThanOrEqual(30_000);
  });

  it('sends the most urgent message first', async () => {
    const clock = makeClock();
    const seen = [];
    const sender = createSender({
      send: async (chatId, text) => seen.push(text),
      maxInFlight: 1,
      ...clock,
      log: silence,
    });

    await Promise.all([
      sender.sendTo(1, 'event-1', { priority: PRIORITY.event }),
      sender.sendTo(2, 'event-2', { priority: PRIORITY.event }),
      sender.sendTo(3, 'target-3', { priority: PRIORITY.target }),
    ]);

    // event-1 was already on its way; the target overtakes event-2.
    expect(seen).toEqual(['event-1', 'target-3', 'event-2']);
  });

  it('keeps one chat in order and paces it to Telegram\'s per-chat limit', async () => {
    const clock = makeClock();
    const seen = [];
    const sender = createSender({
      send: async (chatId, text) => seen.push([text, clock.time]),
      ...clock,
      log: silence,
    });

    await Promise.all([sender.sendTo(7, 'first'), sender.sendTo(7, 'second')]);

    expect(seen.map(([text]) => text)).toEqual(['first', 'second']);
    expect(seen[1][1] - seen[0][1]).toBeGreaterThanOrEqual(1000);
  });

  it('does not send a target warning that has gone stale in the queue', async () => {
    // "A missile approaching" two minutes late has already arrived or gone.
    const clock = makeClock();
    let attempts = 0;
    const sender = createSender({
      send: async () => {
        attempts += 1;
        throw flood(120);
      },
      maxFloodWaitMs: 600_000,
      ...clock,
      log: silence,
    });

    await expect(sender.sendTo(1, 'ракета', { priority: PRIORITY.target, ttlMs: 90_000 })).resolves.toBe('expired');
    expect(attempts).toBe(1);
  });

  it('follows a group to its new supergroup id instead of dropping it', async () => {
    const clock = makeClock();
    const onMigrate = vi.fn();
    const onDeadChat = vi.fn();
    const delivered = [];
    const sender = createSender({
      send: async (chatId) => {
        if (chatId === -1) throw upgraded(-1, -100);
        delivered.push(chatId);
      },
      onMigrate,
      onDeadChat,
      ...clock,
      log: silence,
    });

    await expect(sender.sendTo(-1, 'тривога')).resolves.toBe('sent');
    expect(delivered).toEqual([-100]);
    expect(onMigrate).toHaveBeenCalledWith(-1, -100);
    expect(onDeadChat).toHaveBeenCalledTimes(0);
  });

  it('falls back to the main chat when the forum topic is gone', async () => {
    const clock = makeClock();
    const onThreadGone = vi.fn();
    const extras = [];
    const sender = createSender({
      send: async (chatId, text, extra) => {
        extras.push(extra);
        if (extra?.message_thread_id) throw threadGone();
      },
      onThreadGone,
      ...clock,
      log: silence,
    });

    await expect(sender.sendTo(5, 'x', { extra: { message_thread_id: 9 } })).resolves.toBe('sent');
    expect(extras[1]?.message_thread_id).toBeUndefined();
    expect(onThreadGone).toHaveBeenCalledWith(5);
  });

  it('keeps a muted group subscribed until refusals have lasted days', async () => {
    const clock = makeClock();
    const onDeadChat = vi.fn();
    const sender = createSender({
      send: async () => {
        throw noRights();
      },
      onDeadChat,
      softDeadAfterMs: 3 * 24 * 3600_000,
      ...clock,
      log: silence,
    });

    await expect(sender.sendTo(3, 'a')).resolves.toBe('failed');
    expect(onDeadChat).toHaveBeenCalledTimes(0);

    clock.advance(3 * 24 * 3600_000);
    await expect(sender.sendTo(3, 'b')).resolves.toBe('dropped');
    expect(onDeadChat).toHaveBeenCalledTimes(1);
  });

  it('a send that never settles times out instead of holding its slot', async () => {
    const clock = makeClock();
    const sender = createSender({
      send: () => new Promise(() => {}),
      sendTimeoutMs: 20,
      maxRetries: 0,
      ...clock,
      log: silence,
    });

    await expect(sender.sendTo(1, 'x')).resolves.toBe('failed');
  });

  it('drain() gives up after timeoutMs so shutdown is bounded', async () => {
    const clock = makeClock();
    const sender = createSender({
      send: () => new Promise(() => {}),
      sendTimeoutMs: 0,
      ...clock,
      log: silence,
    });

    sender.sendTo(1, 'x');
    await expect(sender.drain({ timeoutMs: 20 })).resolves.toBe(false);
  });

  it('snapshot() and restore() carry a backlog across a restart', async () => {
    const clock = makeClock();
    const stuck = createSender({
      send: () => new Promise(() => {}),
      sendTimeoutMs: 0,
      maxInFlight: 1,
      ...clock,
      log: silence,
    });
    stuck.sendTo(1, 'in flight');
    stuck.sendTo(2, 'waiting', { priority: PRIORITY.alert, extra: { message_thread_id: 4 } });
    await Promise.resolve();

    const saved = JSON.parse(JSON.stringify(stuck.snapshot()));
    expect(saved.map((entry) => entry.text)).toEqual(['waiting']);

    const seen = [];
    const fresh = createSender({
      send: async (chatId, text, extra) => seen.push([chatId, text, extra?.message_thread_id]),
      ...clock,
      log: silence,
    });
    expect(fresh.restore(saved)).toBe(1);
    await fresh.drain();
    expect(seen).toEqual([[2, 'waiting', 4]]);
  });

  it('within one priority the most urgent goes first: ballistic before a cruise missile', async () => {
    const clock = makeClock();
    const seen = [];
    const sender = createSender({
      send: async (chatId, text) => seen.push(text),
      maxInFlight: 1,
      ...clock,
      log: silence,
    });

    await Promise.all([
      sender.sendTo(1, 'first out', { priority: PRIORITY.target }),
      sender.sendTo(2, 'cruise, far', { priority: PRIORITY.target, urgency: 40 }),
      sender.sendTo(3, 'cruise, near', { priority: PRIORITY.target, urgency: 20 }),
      sender.sendTo(4, 'ballistic', { priority: PRIORITY.target, urgency: 0 }),
    ]);

    expect(seen).toEqual(['first out', 'ballistic', 'cruise, near', 'cruise, far']);
  });

  it('asks whether a queued message is still true right before it goes', async () => {
    const clock = makeClock();
    const seen = [];
    const sender = createSender({
      send: async (chatId, text) => seen.push(text),
      validate: (item) => item.meta?.kind !== 'alert-off',
      ...clock,
      log: silence,
    });

    const results = await Promise.all([
      sender.sendTo(1, 'тривога', { meta: { kind: 'alert-on' } }),
      sender.sendTo(2, 'відбій', { meta: { kind: 'alert-off' } }),
    ]);

    expect(results).toEqual(['sent', 'stale']);
    expect(seen).toEqual(['тривога']);
  });

  it('a validator that throws never costs a message', async () => {
    const clock = makeClock();
    const sender = createSender({
      send: async () => {},
      validate: () => {
        throw new Error('boom');
      },
      ...clock,
      log: silence,
    });
    await expect(sender.sendTo(1, 'тривога', { meta: { kind: 'alert-on' } })).resolves.toBe('sent');
  });

  it('hands the delivered Telegram message to onSent, with the item\'s meta', async () => {
    const clock = makeClock();
    const onSent = vi.fn();
    const sender = createSender({
      send: async () => ({ message_id: 77 }),
      onSent,
      ...clock,
      log: silence,
    });
    await sender.sendTo(5, 'ціль', { meta: { kind: 'threat', region: 'c:київ' } });
    expect(onSent).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 5, text: 'ціль', meta: { kind: 'threat', region: 'c:київ' } }),
      { message_id: 77 }
    );
  });

  it('restore() keeps meta and urgency, and drops what the validator rejects', async () => {
    const clock = makeClock();
    const stuck = createSender({ send: () => new Promise(() => {}), sendTimeoutMs: 0, maxInFlight: 1, ...clock, log: silence });
    stuck.sendTo(1, 'in flight');
    stuck.sendTo(2, 'тривога', { meta: { kind: 'alert-on', region: 'c:київ' }, urgency: 3 });
    stuck.sendTo(3, 'відбій', { meta: { kind: 'alert-off', region: 'c:київ' } });
    await Promise.resolve();
    const saved = JSON.parse(JSON.stringify(stuck.snapshot()));
    expect(saved.map((e) => [e.text, e.meta?.kind, e.urgency])).toEqual([
      ['тривога', 'alert-on', 3],
      ['відбій', 'alert-off', undefined],
    ]);

    const seen = [];
    const fresh = createSender({
      send: async (chatId, text) => seen.push(text),
      validate: (item) => item.meta?.kind !== 'alert-off',
      ...clock,
      log: silence,
    });
    expect(fresh.restore(saved)).toBe(1);
    await fresh.drain();
    expect(seen).toEqual(['тривога']);
  });
});

/**
 * Telegram takes about twenty messages a minute into one group. Routine news
 * used to spend all of them, and a ballistic warning then waited out the
 * flood-wait with them.
 */
describe('a group\'s twenty messages a minute', () => {
  const GROUP = -100;
  const run = async (sender, clock, count, opts, chatId = GROUP) => {
    const at = [];
    await Promise.all(Array.from({ length: count }, () => sender.sendTo(chatId, 'x', opts).then(() => at.push(clock.time))));
    return at;
  };
  const make = (extra = {}) => {
    const clock = makeClock();
    const sent = [];
    const sender = createSender({ send: async (chatId, text) => { sent.push({ chatId, text, at: clock.time }); }, ...clock, log: silence, ...extra });
    return { clock, sent, sender };
  };

  it('routine messages leave room; the rest of them wait for the minute to pass', async () => {
    const { clock, sent, sender } = make();
    await run(sender, clock, 20, { priority: PRIORITY.event });
    const firstMinute = sent.filter((s) => s.at < 60_000);
    expect(firstMinute).toHaveLength(14);
    expect(sent).toHaveLength(20); // late, not lost
  });

  it('a warning takes the room that was kept, at once', async () => {
    const { clock, sent, sender } = make();
    const routine = run(sender, clock, 20, { priority: PRIORITY.event });
    // Queued behind fourteen routine ones and six more that are being held.
    const late = new Promise((resolve) => {
      const wait = () => (sent.length >= 14 ? resolve(sender.sendTo(GROUP, 'BALLISTIC', { priority: PRIORITY.target })) : Promise.resolve().then(wait));
      wait();
    });
    await late;
    const ballistic = sent.find((s) => s.text === 'BALLISTIC');
    expect(ballistic.at).toBeLessThan(20_000);
    await routine;
  });

  it('a siren is never held, however much was said', async () => {
    const { clock, sent, sender } = make();
    await run(sender, clock, 18, { priority: PRIORITY.alert });
    expect(sent.at(-1).at).toBeLessThan(20_000);
  });

  it('answers to people count too', async () => {
    const { clock, sent, sender } = make();
    for (let n = 0; n < 14; n += 1) sender.takeRoom(GROUP);
    await run(sender, clock, 1, { priority: PRIORITY.event });
    expect(sent[0].at).toBeGreaterThanOrEqual(60_000);
  });

  it('says when a group has no room left for an answer, and when it has again', () => {
    const { clock, sender } = make();
    expect(sender.hasRoom(GROUP)).toBe(true);
    for (let n = 0; n < 14; n += 1) sender.takeRoom(GROUP);
    expect(sender.hasRoom(GROUP)).toBe(false);
    expect(sender.hasRoom(-200)).toBe(true);
    clock.advance(60_001);
    expect(sender.hasRoom(GROUP)).toBe(true);
  });

  it('commands get a little more room than chatter, never all of it — even all at once', () => {
    const { sender } = make();
    // Counted when accepted: twenty /map in one poll are all accepted before
    // the first of them is answered.
    const accepted = Array.from({ length: 20 }, () => sender.takeRoom(GROUP, GROUP_COMMANDS_PER_WINDOW));
    expect(accepted.filter(Boolean)).toHaveLength(17);
    expect(sender.takeRoom(GROUP)).toBe(false);
    expect(sender.takeRoom(55)).toBe(true);
  });

  it('a private chat has no such limit', async () => {
    const { clock, sent, sender } = make();
    await run(sender, clock, 20, { priority: PRIORITY.event }, 55);
    expect(sent.at(-1).at).toBeLessThan(25_000);
    for (let n = 0; n < 30; n += 1) sender.takeRoom(55);
    expect(sender.hasRoom(55)).toBe(true);
  });
});

/**
 * Edits stand aside for warnings that could go now. A message waiting for its
 * own chat cannot, and must not leave every other chat's siren line out of date.
 */
describe('hasReady: whether anything queued could go out at this moment', () => {
  const still = () => new Promise(() => {});
  /** A clock that moves only by hand, so a waiting message stays waiting. */
  const make = (send) => {
    let t = 0;
    const sender = createSender({ send, now: () => t, sleep: still, sendTimeoutMs: 0, log: silence });
    return { sender, pass: (ms) => { t += ms; } };
  };
  const settled = () => new Promise((resolve) => setImmediate(resolve));

  it('is false for an empty queue', () => {
    expect(make(async () => {}).sender.hasReady()).toBe(false);
  });

  it('is true for a message that is free to go', () => {
    const { sender } = make(still);
    sender.sendTo(1, 'a');
    // Behind the first only by the global pacing; its chat is free.
    sender.sendTo(2, 'b');
    expect(sender.hasReady()).toBe(true);
  });

  it('is false while the only chat with a message has one in flight', () => {
    const { sender } = make(still);
    sender.sendTo(1, 'a');
    sender.sendTo(1, 'b');
    expect(sender.pending()).toBe(2);
    expect(sender.hasReady()).toBe(false);
  });

  it('is false through a chat\'s pacing, and true after it', async () => {
    const { sender, pass } = make(async () => {});
    sender.sendTo(1, 'a');
    await settled();
    sender.sendTo(1, 'b');
    expect(sender.hasReady()).toBe(false);
    pass(1_000);
    expect(sender.hasReady()).toBe(true);
  });

  it('is false through a flood wait', async () => {
    const { sender, pass } = make(async () => { throw flood(50); });
    sender.sendTo(1, 'a');
    await settled();
    pass(49_000);
    expect(sender.pending()).toBe(1);
    expect(sender.hasReady()).toBe(false);
    pass(1_000);
    expect(sender.hasReady()).toBe(true);
  });

  it('is false while a routine message waits for room in a group\'s minute, not a warning', () => {
    const { sender } = make(still);
    for (let n = 0; n < 14; n += 1) sender.takeRoom(-5);
    sender.sendTo(-5, 'news', { priority: PRIORITY.event });
    expect(sender.hasReady()).toBe(false);
    const other = make(still).sender;
    for (let n = 0; n < 14; n += 1) other.takeRoom(-5);
    // Something goes first, so the warning is still queued when asked about.
    other.sendTo(9, 'a');
    other.sendTo(-5, 'ціль', { priority: PRIORITY.target });
    expect(other.hasReady()).toBe(true);
  });

  it('is false for a message that has expired where it waits', async () => {
    const { sender, pass } = make(async () => { throw flood(50); });
    sender.sendTo(1, 'a', { ttlMs: 10_000 });
    await settled();
    pass(60_000);
    expect(sender.hasReady()).toBe(false);
  });
});
