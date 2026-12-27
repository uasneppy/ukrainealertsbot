/**
 * bot.js helpers that decide where a notification goes and how env knobs are
 * read — exported precisely so they don't need a Telegram token to test.
 */
import { describe, it, expect } from 'vitest';

import {
  advisoryRoute,
  parseListEnv,
  formatSubscribeReply,
  formatSubscriptionList,
  formatHelp,
  OFFICIAL_ALERTS_NOTE,
  threatRoute,
  eventPriority,
  formatSubscribeStatus,
  formatSubscribeTargets,
} from '../bot.js';
import { formatCatchUp } from '../neptun/notifyPolicy.js';
import { PRIORITY } from '../telegramSender.js';
import { resolveRegion } from '../neptun/regionResolver.js';
import { stripHtml } from '../neptun/telegramFormat.js';

describe('advisoryRoute', () => {
  it('routes a ballistic advisory to the ballistic category under the nationwide key', () => {
    expect(advisoryRoute('ballistic', 'c:київ')).toEqual({ category: 'ballistic', key: 'ballistic_threat|c:київ' });
  });

  it('routes any other advisory to targets with its own key', () => {
    expect(advisoryRoute('kab', 'o:харківська')).toEqual({ category: 'targets', key: 'kab_advisory|o:харківська' });
  });
});

describe('parseListEnv', () => {
  it('keeps the default for unset or empty (docker compose passes "")', () => {
    expect(parseListEnv(undefined, 'dflt')).toBe('dflt');
    expect(parseListEnv('', 'dflt')).toBe('dflt');
    expect(parseListEnv('   ', 'dflt')).toBe('dflt');
  });

  it('turns none/off into an empty list and splits a comma list', () => {
    expect(parseListEnv('none', 'dflt')).toEqual([]);
    expect(parseListEnv('OFF', 'dflt')).toEqual([]);
    expect(parseListEnv('@KPSZSU, rozvidkaneba ,', 'dflt')).toEqual(['@kpszsu', 'rozvidkaneba']);
  });
});

describe('subscription replies point at /settings', () => {
  it('after subscribing', () => {
    expect(formatSubscribeReply({ ok: true, region: { name: 'Київ' } }, 'київ')).toContain('/settings');
  });

  it('in the subscription list', () => {
    expect(formatSubscriptionList([{ name: 'Київ' }])).toContain('/settings');
  });
});

describe('not an official warning system', () => {
  // Kontur's terms (§5): its data must not pass for official, and the official
  // alert has priority. /start is where a new user first looks.
  it('says so in /start and /help', () => {
    const text = stripHtml(formatHelp());
    expect(text).toContain('неофіційне зведення');
    expect(text).toContain('орієнтуйтесь на сирени');
    expect(text).toContain('kontur.systems');
    expect(text).toContain('alerts.in.ua');
    expect(text).toContain('/subscribe');
  });

  it('says so when someone subscribes — the moment they start relying on it', () => {
    expect(stripHtml(formatSubscribeReply({ ok: true, region: { name: 'Київ' } }, 'київ'))).toContain(OFFICIAL_ALERTS_NOTE);
  });

  it('keeps the help text valid Telegram HTML', () => {
    // "<регіон>" unescaped would make Telegram reject the whole message.
    expect(formatHelp()).not.toMatch(/<регіон>/);
  });
});

describe('threatRoute', () => {
  it('files a live ballistic missile under «Балістика», everything else under targets', () => {
    expect(threatRoute('ballistic')).toBe('ballistic');
    expect(threatRoute('Ballistic')).toBe('ballistic');
    expect(threatRoute('missile')).toBe('targets');
    expect(threatRoute('kab')).toBe('targets');
    expect(threatRoute(undefined)).toBe('targets');
  });
});

describe('eventPriority', () => {
  it('puts launches minutes from impact ahead of launch counts', () => {
    expect(eventPriority('ballistic')).toBe(PRIORITY.alert);
    expect(eventPriority('mig31k')).toBe(PRIORITY.alert);
    expect(eventPriority('uav')).toBe(PRIORITY.event);
    expect(eventPriority('strategic')).toBe(PRIORITY.event);
  });
});

describe('formatSubscribeStatus', () => {
  it('says nothing without fresh data', () => {
    expect(formatSubscribeStatus(null)).toBe('');
  });

  it('says when there is no alert', () => {
    expect(formatSubscribeStatus({ alertActive: false })).toContain('тривоги немає');
  });

  it('names a running alert, its level only when the feed stated it, and when it began', () => {
    const since = '2026-12-16T10:05:00Z'; // 12:05 Kyiv
    const red = stripHtml(formatSubscribeStatus({ alertActive: true, alertScope: 'oblast', alertSince: since, alertLevel: 'red', alertLevelKnown: true }));
    expect(red).toContain('🔴');
    expect(red).toContain('тривога з 12:05');
    const unknown = formatSubscribeStatus({ alertActive: true, alertScope: 'oblast', alertSince: since, alertLevel: 'red', alertLevelKnown: false });
    expect(unknown).toContain('🚨');
    expect(unknown).not.toContain('🔴');
  });

  it('says when only some districts are under alert', () => {
    expect(stripHtml(formatSubscribeStatus({ alertActive: true, alertScope: 'raions', alertSince: '' }))).toContain('в окремих районах області');
  });

  it('goes right under the confirmation in the /subscribe reply', () => {
    const region = resolveRegion('київ');
    const text = stripHtml(formatSubscribeReply({ ok: true, region }, 'київ', '🟢 Зараз тривоги немає.'));
    expect(text.split('\n')[1]).toBe('🟢 Зараз тривоги немає.');
    expect(stripHtml(formatSubscribeReply({ ok: true, region }, 'київ')).split('\n')[1]).toBe('');
  });
});

// W17: subscribing mid-raid seeds what is in the air silently, so the reply
// is the only place the new subscriber can learn of it.
describe('formatSubscribeTargets', () => {
  const t = (count = 1) => ({ count });

  it('counts what is in the region and nearby right now, by objects not markers', () => {
    const text = stripHtml(formatSubscribeTargets({ threatsIn: [t(), t(3)], threatsNear: [t()] }));
    expect(text).toContain('у регіоні 4');
    expect(text).toContain('поблизу 1');
    expect(text).toContain('/map');
  });

  it('is empty when the sky over the region is clear or there is no fresh data', () => {
    expect(formatSubscribeTargets({ threatsIn: [], threatsNear: [] })).toBe('');
    expect(formatSubscribeTargets(null)).toBe('');
  });

  it('is part of the subscribe reply when given', () => {
    const reply = formatSubscribeReply({ ok: true, region: { name: 'Київ' } }, 'київ', '🟢 Зараз тривоги немає.', '⚠️ цілі');
    expect(reply).toContain('⚠️ цілі');
  });
});

describe('subscribing to the whole country', () => {
  const COUNTRY = { ok: true, region: resolveRegion('україна') };

  it('says what will come, and that no city\'s siren is among it', () => {
    const text = stripHtml(formatSubscribeReply(COUNTRY, 'україна'));
    expect(text).toContain('Вся Україна');
    expect(text).toContain('загальнодержавні загрози');
    expect(text).toMatch(/тривог.* не надсилатиму/iu);
    expect(text).toContain('/subscribe київ');
    expect(text).toContain(OFFICIAL_ALERTS_NOTE);
  });

  it('tells a chat that mistyped a city that the country is an option too', () => {
    expect(stripHtml(formatSubscribeReply({ ok: false, reason: 'unresolved' }, 'мордор'))).toContain('/subscribe україна');
  });
});

describe('what is not known, and what is only aimed here', () => {
  it('never says there is no alert when the sirens are unknown', () => {
    const line = stripHtml(formatSubscribeStatus({ alertActive: false, alertUnknown: true }));
    expect(line).toBe('⚪ Стан тривоги невідомий.');
  });

  it('counts a target heading for the region apart from one that is in it', () => {
    const text = stripHtml(formatSubscribeTargets({
      threatsIn: [{ count: 1 }, { count: 3, destination: true }], threatsNear: [],
    }));
    expect(text).toContain('у регіоні 1, курсом на регіон 3');
    expect(stripHtml(formatSubscribeTargets({ threatsIn: [{ destination: true }], threatsNear: [] }))).not.toContain('у регіоні');
  });

  it('counts them apart in a catch-up too', () => {
    const text = stripHtml(formatCatchUp({ region: { name: 'Київ' }, aimed: 2, alertActive: false }));
    expect(text).toContain('курсом на регіон 2');
    expect(text).not.toContain('у регіоні');
  });
});
