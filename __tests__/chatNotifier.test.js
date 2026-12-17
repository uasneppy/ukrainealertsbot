/**
 * The same ballistic risk reaches the bot twice — as a NEPTUN marker over the
 * city and as the Air Force's own message. Both are true; one message is the
 * warning, the second is the bot repeating itself.
 */
import { describe, it, expect, vi } from 'vitest';

import { createChatNotifier } from '../neptun/chatNotifier.js';

function make({ settings = {}, dedupeMs = 60_000 } = {}) {
  const sendTo = vi.fn();
  let clock = 1_000_000;
  const notifier = createChatNotifier({
    sendTo,
    getSettings: (chatId) => settings[chatId] ?? {},
    dedupeMs,
    now: () => clock,
  });
  return { notifier, sendTo, advance: (ms) => { clock += ms; } };
}

describe('createChatNotifier', () => {
  it('requires its dependencies', () => {
    expect(() => createChatNotifier()).toThrow('sendTo is required');
    expect(() => createChatNotifier({ sendTo() {} })).toThrow('getSettings is required');
  });

  it('sends to every chat that has not muted the category', () => {
    const { notifier, sendTo } = make({ settings: { 2: { kalibr: false } } });
    const result = notifier.deliver({ category: 'kalibr', text: 'x', chatIds: ['1', '2', '3'] });

    expect(result).toMatchObject({ sent: ['1', '3'], muted: ['2'] });
    expect(sendTo).toHaveBeenCalledTimes(2);
  });

  it('always sends when no key is given — alerts are never deduplicated', () => {
    const { notifier, sendTo } = make();
    notifier.deliver({ category: 'alert', text: 'a', chatIds: ['1'] });
    notifier.deliver({ category: 'alert', text: 'a', chatIds: ['1'] });
    expect(sendTo).toHaveBeenCalledTimes(2);
  });

  it('sends a keyed message once per chat per window', () => {
    const { notifier, sendTo, advance } = make({ dedupeMs: 60_000 });
    notifier.deliver({ category: 'ballistic', key: 'ballistic_threat', text: 'a', chatIds: ['1'] });
    const second = notifier.deliver({ category: 'ballistic', key: 'ballistic_threat', text: 'b', chatIds: ['1'] });
    expect(second.deduped).toEqual(['1']);

    advance(61_000);
    notifier.deliver({ category: 'ballistic', key: 'ballistic_threat', text: 'c', chatIds: ['1'] });
    expect(sendTo).toHaveBeenCalledTimes(2);
  });

  it('a nationwide warning silences the regional variant, not the other way round', () => {
    const { notifier, sendTo } = make();
    notifier.deliver({ category: 'ballistic', key: 'ballistic_threat', text: 'national', chatIds: ['1'] });
    notifier.deliver({ category: 'ballistic', key: 'ballistic_threat|c:київ', text: 'kyiv', chatIds: ['1'] });
    expect(sendTo).toHaveBeenCalledTimes(1);

    const other = make();
    other.notifier.deliver({ category: 'ballistic', key: 'ballistic_threat|c:київ', text: 'kyiv', chatIds: ['1'] });
    other.notifier.deliver({ category: 'ballistic', key: 'ballistic_threat', text: 'national', chatIds: ['1'] });
    expect(other.sendTo).toHaveBeenCalledTimes(2);
  });

  it('keeps regions independent of each other', () => {
    const { notifier, sendTo } = make();
    notifier.deliver({ category: 'ballistic', key: 'ballistic_threat|c:київ', text: 'a', chatIds: ['1'] });
    notifier.deliver({ category: 'ballistic', key: 'ballistic_threat|c:харків', text: 'b', chatIds: ['1'] });
    expect(sendTo).toHaveBeenCalledTimes(2);
  });

  it('keeps chats independent of each other', () => {
    const { notifier, sendTo } = make();
    notifier.deliver({ category: 'mig31k', key: 'mig31k_takeoff', text: 'a', chatIds: ['1'] });
    notifier.deliver({ category: 'mig31k', key: 'mig31k_takeoff', text: 'a', chatIds: ['2'] });
    expect(sendTo).toHaveBeenCalledTimes(2);
  });
});

describe('per-chat text and send options', () => {
  it('renders each chat\'s own text and skips a chat with nothing new', () => {
    const { notifier, sendTo } = make();
    const result = notifier.deliver({
      category: 'targets',
      text: 'unused',
      chatIds: ['1', '2'],
      render: (id) => (id === '1' ? 'для 1' : null),
      sendOpts: { priority: 0 },
    });
    expect(sendTo).toHaveBeenCalledTimes(1);
    expect(sendTo).toHaveBeenCalledWith('1', 'для 1', { priority: 0 });
    expect(result).toMatchObject({ sent: ['1'], deduped: ['2'] });
  });

  it('keeps the two-argument call when no options are given', () => {
    const { notifier, sendTo } = make();
    notifier.deliver({ category: 'uav', text: 'x', chatIds: ['1'] });
    expect(sendTo.mock.calls[0]).toEqual(['1', 'x']);
  });
});

describe('createChatNotifier — "told" means delivered', () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));

  function makeAsync(result) {
    let clock = 0;
    const sendTo = vi.fn(async () => result.value);
    const onUndelivered = vi.fn();
    const notifier = createChatNotifier({ sendTo, getSettings: () => ({}), onUndelivered, dedupeMs: 60_000, now: () => clock });
    return { notifier, sendTo, onUndelivered, advance: (ms) => (clock += ms) };
  }

  it('a message that never went out does not silence the next one', async () => {
    const result = { value: 'failed' };
    const { notifier, sendTo } = makeAsync(result);
    notifier.deliver({ category: 'ballistic', key: 'ballistic_threat', text: 'загроза', chatIds: ['1'] });
    await flush();
    result.value = 'sent';
    const second = notifier.deliver({ category: 'ballistic', key: 'ballistic_threat', text: 'загроза', chatIds: ['1'] });
    expect(second.sent).toEqual(['1']);
    expect(sendTo).toHaveBeenCalledTimes(2);
  });

  it('a delivered message still silences its repeat', async () => {
    const { notifier } = makeAsync({ value: 'sent' });
    notifier.deliver({ category: 'ballistic', key: 'ballistic_threat', text: 'загроза', chatIds: ['1'] });
    await flush();
    expect(notifier.deliver({ category: 'ballistic', key: 'ballistic_threat', text: 'загроза', chatIds: ['1'] }).deduped).toEqual(['1']);
  });

  it('a repeat queued while the first is still on its way is not sent twice', () => {
    const { notifier, sendTo } = makeAsync({ value: 'sent' });
    notifier.deliver({ category: 'ballistic', key: 'k', text: 'a', chatIds: ['1'] });
    notifier.deliver({ category: 'ballistic', key: 'k', text: 'a', chatIds: ['1'] });
    expect(sendTo).toHaveBeenCalledTimes(1);
  });

  it('reports an expired or failed message so the caller can catch the chat up', async () => {
    const result = { value: 'expired' };
    const { notifier, onUndelivered } = makeAsync(result);
    notifier.deliver({ category: 'targets', text: 'ціль', chatIds: ['7'], context: { kind: 'threat', region: 'c:київ' } });
    await flush();
    expect(onUndelivered).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: '7', result: 'expired', context: { kind: 'threat', region: 'c:київ' } })
    );
  });

  it('a dead chat is not reported for catch-up', async () => {
    const { notifier, onUndelivered } = makeAsync({ value: 'dropped' });
    notifier.deliver({ category: 'targets', text: 'ціль', chatIds: ['7'] });
    await flush();
    expect(onUndelivered).not.toHaveBeenCalled();
  });

  it('tells the per-chat renderer how its message ended', async () => {
    const { notifier } = makeAsync({ value: 'expired' });
    const settled = vi.fn();
    notifier.deliver({ category: 'targets', chatIds: ['7'], render: () => ({ text: 'ціль', onSettled: settled }) });
    await flush();
    expect(settled).toHaveBeenCalledWith('expired');
  });
});

describe('createChatNotifier — fresh events and category modes', () => {
  it('a fresh event is sent inside the window, and still silences the regional variant', () => {
    const { notifier, sendTo } = make();
    notifier.deliver({ category: 'uav', key: 'uav_launch', text: 'хвиля 1', chatIds: ['1'] });
    const second = notifier.deliver({ category: 'uav', key: 'uav_launch', text: 'хвиля 2', chatIds: ['1'], fresh: true });
    expect(second.sent).toEqual(['1']);
    const regional = notifier.deliver({ category: 'uav', key: 'uav_launch|c:київ', text: 'регіон', chatIds: ['1'] });
    expect(regional.deduped).toEqual(['1']);
    expect(sendTo).toHaveBeenCalledTimes(2);
  });

  it('an opt-in category is silent unless the chat turned it on', () => {
    const { notifier } = make({ settings: { 1: { drones: true }, 2: {} } });
    const r = notifier.deliver({ category: 'drones', optIn: true, text: 'дрони', chatIds: ['1', '2'] });
    expect(r.sent).toEqual(['1']);
    expect(r.muted).toEqual(['2']);
  });
});

