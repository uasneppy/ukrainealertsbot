/**
 * From one watcher event to each chat's message: who hears it, whose city is
 * named first, how loud it is at night, and how often a chat hears about the
 * same missiles while a channel posts every turn they take.
 */
import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createEventFanout } from '../neptun/eventFanout.js';
import { createChatNotifier } from '../neptun/chatNotifier.js';
import { formatEventNotification } from '../neptun/eventDetector.js';
import { resolveRegion } from '../neptun/regionResolver.js';
import { quietAtNight } from '../neptun/notifyPolicy.js';
import { stripHtml } from '../neptun/telegramFormat.js';
import { PRIORITY } from '../telegramSender.js';
import { recordEventState, loadEventState, flushEventState, __resetEventState } from '../neptun/eventState.js';

const MIN = 60_000;
/** chats: { id: ['київ', …] } */
function make(chats, { settings = {}, mode = 'standard', result = 'sent', onUndelivered = null } = {}) {
  let clock = 1_000_000;
  const sent = [];
  const notifier = createChatNotifier({
    sendTo: (chatId, text, opts) => { sent.push({ chatId, text: stripHtml(text), opts }); return Promise.resolve(result); },
    getSettings: () => settings,
    onUndelivered,
    now: () => clock,
  });
  const fanout = createEventFanout({
    chatNotifier: notifier,
    subscriptions: () => Object.entries(chats).map(([chatId, names]) => ({ chatId, regions: names.map(resolveRegion) })),
    getMode: () => mode,
    now: () => clock,
  });
  return { fanout, sent, notifier, to: () => sent.map((s) => s.chatId), advance: (ms) => { clock += ms; } };
}
const CHATS = { kyiv: ['київ'], kyivObl: ['київщина'], lviv: ['львів'], both: ['київ', 'київщина'] };

const LAUNCH = {
  kind: 'ballistic_launch', category: 'ballistic', count: null, quote: 'Пуск балістики на Київ', channel: '@kpszsu',
  date: '2026-12-10T18:04:00Z', wave: false, scope: 'all', regions: ['c:київ'], text: 'Пуск балістики на Київ',
};
const TRACK = {
  kind: 'zircon_launch', category: 'ballistic', count: 2, quote: '2х Циркони повз Ніжин, далі Київ', channel: '@war_monitor',
  date: '2026-12-10T18:06:00Z', wave: false, scope: 'regions', regions: ['c:київ'], text: '❗️ 2х Циркони повз Ніжин, далі Київ.', track: true,
};

describe('who hears it', () => {
  it('a nationwide event goes to every chat', () => {
    const h = make(CHATS);
    h.fanout(LAUNCH);
    expect(h.to()).toEqual(['kyiv', 'kyivObl', 'lviv', 'both']);
  });

  it('a missile over one region goes to that region — once per chat, however many of its regions match', () => {
    const h = make(CHATS);
    h.fanout(TRACK);
    expect(h.to()).toEqual(['kyiv', 'kyivObl', 'both']);
  });

  it('a chat hears about the same missiles again after ten minutes, not at every turn', () => {
    const h = make({ kyiv: ['київ'] });
    h.fanout(TRACK);
    h.advance(3 * MIN);
    h.fanout({ ...TRACK, text: 'Київ 2х Циркони' });
    expect(h.sent).toHaveLength(1);
    h.fanout({ ...TRACK, kind: 'kh22_launch' }); // another weapon is another warning
    expect(h.sent).toHaveLength(2);
    h.advance(8 * MIN);
    h.fanout(TRACK);
    expect(h.sent).toHaveLength(3);
  });

  it('the nationwide warning a moment ago does not silence the one about your own city', () => {
    const h = make({ kyiv: ['київ'] });
    h.fanout({ ...LAUNCH, kind: 'zircon_launch', regions: [] });
    h.fanout(TRACK);
    expect(h.sent).toHaveLength(2);
  });

  it('a nationwide warning that named your city is that warning: the same missile is not said twice', () => {
    const h = make({ kyiv: ['київ'], dnipro: ['дніпро'] });
    h.fanout(LAUNCH);
    h.fanout({ ...LAUNCH, scope: 'regions', track: true, regions: ['c:київ', 'c:дніпро'], text: 'Київ, Дніпро — спуск балістики' });
    expect(h.to()).toEqual(['kyiv', 'dnipro', 'dnipro']);
  });

  it('a warning that never arrived does not count as told', async () => {
    const h = make({ kyiv: ['київ'] }, { result: 'expired' });
    h.fanout(TRACK);
    await Promise.resolve(); await Promise.resolve();
    h.advance(MIN);
    h.fanout(TRACK);
    expect(h.sent).toHaveLength(2);
  });

  it('a muted category stays muted', () => {
    const h = make(CHATS, { settings: { ballistic: false } });
    h.fanout(LAUNCH);
    h.fanout(TRACK);
    expect(h.sent).toEqual([]);
  });
});

describe('how it is sent', () => {
  it('a missile over the chat\'s own city goes first and does not outlive itself in the queue', () => {
    const h = make({ kyiv: ['київ'] });
    h.fanout(TRACK);
    expect(h.sent[0].opts.priority).toBe(PRIORITY.target);
    expect(h.sent[0].opts.ttlMs).toBeLessThanOrEqual(2 * MIN);
  });

  it('launch warnings jump the queue; preparation does not', () => {
    const h = make({ lviv: ['львів'] });
    h.fanout(LAUNCH);
    h.fanout({ ...LAUNCH, kind: 'strike_prepare', category: 'strategic' });
    h.fanout({ ...LAUNCH, kind: 'cruise_launch', category: 'strategic' });
    expect(h.sent.map((s) => s.opts.priority)).toEqual([PRIORITY.alert, PRIORITY.event, PRIORITY.event]);
  });

  it('at night the news that can wait makes no sound: preparation and stand-downs', () => {
    expect(quietAtNight('strategic', 'standard', 'strike_prepare')).toBe(true);
    expect(quietAtNight('ballistic', 'max', 'ballistic_over')).toBe(true);
    expect(quietAtNight('strategic', 'standard', 'cruise_launch')).toBe(false);
    expect(quietAtNight('ballistic', 'calm', 'ballistic_launch')).toBe(false);
    const h = make({ kyiv: ['київ'] });
    h.fanout({ ...LAUNCH, kind: 'strike_prepare', category: 'strategic' });
    h.fanout(LAUNCH);
    expect(h.sent.map((s) => Boolean(s.opts.quietAtNight))).toEqual([true, false]);
  });
});

describe('a nationwide launch that names the chat\'s own city', () => {
  const first = (h, chatId) => h.sent.find((s) => s.chatId === chatId).text.split('\n')[0];

  it('says so in the first line — the one a phone shows — and only there', () => {
    const h = make({ ...CHATS, brovary: ['бровари'], two: ['київ', 'львів'] });
    h.fanout(LAUNCH);
    expect(first(h, 'kyiv')).toBe('🎯 Стосується вас: Київ');
    expect(first(h, 'kyivObl')).toBe('🎯 Стосується вас: Київська область');
    expect(first(h, 'brovary')).toBe('🎯 Стосується вас: Бровари');
    expect(first(h, 'two')).toBe('🎯 Стосується вас: Київ');
    expect(first(h, 'lviv')).toBe('💥 Пуск балістики');
    expect(h.sent.find((s) => s.chatId === 'kyiv').text).toContain('💥 Пуск балістики');
  });

  it('goes ahead of everything else in that chat\'s queue', () => {
    const h = make({ kyiv: ['київ'], lviv: ['львів'] });
    h.fanout(LAUNCH);
    h.fanout({ ...LAUNCH, kind: 'cruise_inbound', category: 'strategic' });
    h.fanout({ ...LAUNCH, kind: 'strike_prepare', category: 'strategic' });
    const of = (chatId) => h.sent.filter((s) => s.chatId === chatId).map((s) => s.opts.priority);
    expect(of('kyiv')).toEqual([PRIORITY.target, PRIORITY.target, PRIORITY.event]);
    expect(of('lviv')).toEqual([PRIORITY.alert, PRIORITY.event, PRIORITY.event]);
  });

  it('a stand-down is not aimed at anyone', () => {
    const h = make({ kyiv: ['київ'] });
    h.fanout({ ...LAUNCH, kind: 'ballistic_over', quote: 'Київ — відбій загрози балістики' });
    expect(first(h, 'kyiv')).toBe('🟢 Відбій загрози балістики');
  });

  it('a chat that follows the whole country gets every nationwide event and no city\'s missiles', () => {
    const h = make({ all: ['україна'], mixed: ['україна', 'київ'] });
    h.fanout(LAUNCH);
    h.fanout({ ...TRACK, kind: 'missile_local', category: 'targets' });
    expect(h.to()).toEqual(['all', 'mixed', 'mixed']);
    expect(first(h, 'all')).toBe('💥 Пуск балістики');
    expect(first(h, 'mixed')).toBe('🎯 Стосується вас: Київ');
  });
});

describe('what it says', () => {
  const text = (event) => stripHtml(formatEventNotification(event));

  it('says how old a post is when it is not fresh', () => {
    expect(text({ ...LAUNCH, ageMs: 8 * MIN })).toContain('20:04 (8 хв тому)');
    expect(text({ ...LAUNCH, ageMs: 40_000 })).not.toContain('тому');
  });

  it('gives the arrival time the channel expects', () => {
    expect(text({ ...LAUNCH, kind: 'cruise_launch', note: 'Від 05:40 очікуємо перші КР у нашому повітряному просторі' }))
      .toContain('🕒 Від 05:40 очікуємо перші КР');
  });

  it('does not call missiles in flight a launch', () => {
    expect(text(TRACK)).toContain('«Циркон» / «Онікс» у повітрі');
    expect(text({ ...TRACK, track: undefined })).toContain('Пуск «Циркон» / «Онікс»');
  });

  it('a stand-down says what it does not mean', () => {
    const over = text({ kind: 'ballistic_over', quote: 'Відбій загрози балістики', channel: '@kpszsu' });
    expect(over).toContain('Відбій загрози балістики');
    expect(over).toContain('Якщо у вас ще триває тривога');
  });

  it('escapes whatever the channel wrote', () => {
    expect(formatEventNotification({ ...LAUNCH, note: '<b>05:40' })).toContain('&lt;b&gt;05:40');
  });
});

describe('the saved event state', () => {
  it('survives a restart, and a damaged file is no state', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'event-state-'));
    const file = path.join(dir, 'eventState.json');
    process.env.EVENT_STATE_FILE = file;
    try {
      __resetEventState();
      expect(await loadEventState()).toBeNull();
      recordEventState({ seen: { a: 1 }, waves: {} });
      await flushEventState();
      __resetEventState();
      expect(await loadEventState()).toEqual({ seen: { a: 1 }, waves: {} });
      await writeFile(file, '{"state":');
      __resetEventState();
      const error = console.error;
      console.error = () => {};
      expect(await loadEventState()).toBeNull();
      console.error = error;
    } finally {
      delete process.env.EVENT_STATE_FILE;
      __resetEventState();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('what a chat was told, by region and by wave', () => {
  const TWO = { pair: ['київ', 'харків'], obl: ['київ', 'київщина'] };

  it('a second city of the same chat gets its own warning', () => {
    const h = make(TWO);
    h.fanout(TRACK);
    h.advance(2 * MIN);
    h.fanout({ ...TRACK, regions: ['c:харків'], quote: '2х Циркони на Харків', text: '2х Циркони на Харків' });
    expect(h.to()).toEqual(['pair', 'obl', 'pair']);
    expect(h.sent.at(-1).text).toContain('на Харків');
    h.advance(2 * MIN);
    h.fanout({ ...TRACK, regions: ['c:київ', 'c:харків'] });
    expect(h.to()).toHaveLength(3);
  });

  it('a nationwide launch that named one city has not told the other', () => {
    const h = make({ pair: TWO.pair });
    h.fanout(LAUNCH);
    h.advance(MIN);
    h.fanout({ ...TRACK, kind: 'ballistic_launch', regions: ['c:харків'] });
    h.fanout({ ...TRACK, kind: 'ballistic_launch', regions: ['c:київ'] });
    expect(h.to()).toHaveLength(2);
  });

  it('a new wave goes out inside the repeat window, a repeat does not', () => {
    const h = make({ lviv: ['львів'] });
    h.fanout(LAUNCH);
    h.advance(6 * MIN);
    h.fanout(LAUNCH);
    expect(h.sent).toHaveLength(1);
    h.fanout({ ...LAUNCH, wave: true });
    expect(h.sent).toHaveLength(2);
  });

  it('a regional warning that expired in the queue is handed back with its region', async () => {
    const onUndelivered = vi.fn();
    const h = make({ kyiv: ['київ'] }, { result: 'expired', onUndelivered });
    h.fanout(TRACK);
    await new Promise((resolve) => setImmediate(resolve));
    expect(onUndelivered).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'kyiv', result: 'expired', context: { region: expect.objectContaining({ name: 'Київ' }), kind: 'event' },
    }));
  });

  it('after a stand-down the same risk is news again, by any route', () => {
    const h = make({ kyiv: ['київ'] });
    const advise = () => h.notifier.deliver({ category: 'ballistic', key: 'ballistic_threat|c:київ', text: 'ризик', chatIds: ['kyiv'] }).sent;
    h.fanout({ ...LAUNCH, kind: 'ballistic_threat', regions: [] });
    h.advance(MIN);
    expect(advise()).toEqual([]);
    h.advance(4 * MIN);
    h.fanout({ ...LAUNCH, kind: 'ballistic_over', wave: true, regions: [] });
    h.advance(7 * MIN);
    expect(advise()).toEqual(['kyiv']);
    expect(advise()).toEqual([]);
  });
});

describe('a chat is quoted the line about its own region', () => {
  const POST = "Перша хвиля:\n❗️ 4 групи далі у напрямку Умані.\n\nДруга хвиля:\n❗️ До 7 груп КР повз Новий Буг, Миколаївщина.\nДалі Кам'янський район Дніпропетровщини.";
  const event = {
    ...TRACK, kind: 'cruise_inbound', category: 'strategic', count: null, text: POST,
    quote: 'До 7 груп КР повз Новий Буг, Миколаївщина', regions: ['c:умань', 'o:миколаївська', 'o:дніпропетровська'],
  };

  it('not another region\'s', () => {
    const h = make({ uman: ['умань'], mykolaiv: ['миколаївщина'], dnipro: ['дніпропетровщина'] });
    h.fanout(event);
    const text = Object.fromEntries(h.sent.map((s) => [s.chatId, s.text]));
    expect(text.uman).toContain('4 групи далі у напрямку Умані');
    expect(text.uman).not.toContain('Новий Буг');
    expect(text.mykolaiv).toContain('«До 7 груп КР повз Новий Буг, Миколаївщина»');
    // The line that names the oblast says nothing without the one it continues.
    expect(text.dnipro).toContain("До 7 груп КР повз Новий Буг, Миколаївщина.\nДалі Кам'янський район Дніпропетровщини");
  });
});

describe('a launch the attack also tells of', () => {
  const KINZHAL = { ...LAUNCH, kind: 'kinzhal_launch', category: 'mig31k', attack: true, quote: 'Пуск «Кинджала» на Київ' };
  const SETTINGS = { off: { ballistic: false }, on: {}, neither: { ballistic: false, mig31k: false } };
  function fanoutFor(event) {
    const sent = [];
    const settings = (chatId) => SETTINGS[chatId] ?? {};
    const fanout = createEventFanout({
      chatNotifier: createChatNotifier({ sendTo: (chatId) => { sent.push(chatId); }, getSettings: settings }),
      subscriptions: () => Object.keys(SETTINGS).map((chatId) => ({ chatId, regions: [resolveRegion('київ')] })),
      getMode: () => 'standard',
      getSettings: settings,
    });
    fanout(event);
    return sent;
  }

  it('kinzhal_launch still reaches a chat with «Балістика» off and «МіГ-31К» on, and only such a chat', () => {
    expect(fanoutFor(KINZHAL)).toEqual(['off']);
    expect(fanoutFor({ ...KINZHAL, scope: 'regions', track: true })).toEqual(['off']);
  });

  it('without the mark it goes to every chat that has «МіГ-31К» on', () => {
    expect(fanoutFor({ ...KINZHAL, attack: undefined })).toEqual(['off', 'on']);
  });
});
