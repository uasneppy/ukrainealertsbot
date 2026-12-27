/**
 * Who hears what, how long a queued warning stays news, and what goes first —
 * the decisions bot.js makes between the watcher and the sender, kept pure so
 * they can be tested without a Telegram token.
 */
import { describe, it, expect, vi } from 'vitest';

import {
  modeAllows,
  eventsForMode,
  threatTtlMs,
  ttlForEvents,
  threatUrgency,
  urgencyForEvents,
  quietAtNight,
  isSuperseded,
  formatCatchUp,
  createCatchUpGate,
} from '../neptun/notifyPolicy.js';
import { stripHtml } from '../neptun/telegramFormat.js';

const ev = (type, stage, extra = {}) => ({ stage, threat: { id: `${type}-${stage}`, type }, ...extra });

describe('modeAllows', () => {
  it('lets each mode hear its own tier and every calmer one', () => {
    expect(modeAllows('calm', 'calm')).toBe(true);
    expect(modeAllows('calm', 'standard')).toBe(false);
    expect(modeAllows('standard', 'standard')).toBe(true);
    expect(modeAllows('standard', 'max')).toBe(false);
    expect(modeAllows('max', 'max')).toBe(true);
  });

  // The safer reading of anything unexpected is "tell them".
  it('treats an event with no tier as one everyone hears, and an unknown mode as standard', () => {
    expect(modeAllows('calm', undefined)).toBe(true);
    expect(modeAllows('whatever', 'standard')).toBe(true);
    expect(modeAllows('whatever', 'max')).toBe(false);
  });

  it('filters a list of events by tier', () => {
    const events = [ev('missile', 'in', { tier: 'calm' }), ev('missile', 'near', { tier: 'standard' }), ev('missile', 'far', { tier: 'max' })];
    expect(eventsForMode(events, 'calm').map((e) => e.stage)).toEqual(['in']);
    expect(eventsForMode(events, 'standard').map((e) => e.stage)).toEqual(['in', 'near']);
    expect(eventsForMode(events, 'max')).toHaveLength(3);
  });
});

describe('threatTtlMs', () => {
  it('is shorter for ballistics than for a cruise missile', () => {
    expect(threatTtlMs('ballistic')).toBe(60_000);
    expect(threatTtlMs('missile')).toBe(180_000);
    expect(threatTtlMs('ballistic')).toBeLessThan(threatTtlMs('kab'));
    expect(threatTtlMs('kab')).toBeLessThan(threatTtlMs('missile'));
    expect(threatTtlMs('uav')).toBe(180_000);
    expect(threatTtlMs('something-new')).toBe(90_000);
  });

  it('lets TARGET_TTL_MS override every type, and 0 mean never drop', () => {
    expect(threatTtlMs('ballistic', 45_000)).toBe(45_000);
    expect(threatTtlMs('missile', 45_000)).toBe(45_000);
    expect(threatTtlMs('missile', 0)).toBeNull();
  });

  // A message stays news as long as any part of it is.
  it('keeps a mixed message for as long as its longest-lived target', () => {
    expect(ttlForEvents([ev('kab', 'in'), ev('missile', 'near')])).toBe(180_000);
    expect(ttlForEvents([ev('kab', 'in')])).toBe(90_000);
    expect(ttlForEvents([], undefined)).toBe(90_000);
    expect(ttlForEvents([ev('kab', 'in')], 0)).toBeNull();
  });
});

describe('threatUrgency', () => {
  it('puts ballistics ahead of everything else', () => {
    expect(threatUrgency(ev('ballistic', 'far'))).toBeLessThan(threatUrgency(ev('missile', 'in')));
    expect(threatUrgency(ev('missile', 'in'))).toBeLessThan(threatUrgency(ev('uav', 'in')));
  });

  it('puts the nearer target first within a type', () => {
    const over = threatUrgency(ev('missile', 'in'));
    const twoMin = threatUrgency(ev('missile', 'near', { etaMin: 2 }));
    const nineMin = threatUrgency(ev('missile', 'near', { etaMin: 9 }));
    const far = threatUrgency(ev('missile', 'far', { etaMin: 20 }));
    expect(over).toBeLessThan(twoMin);
    expect(twoMin).toBeLessThan(nineMin);
    expect(nineMin).toBeLessThan(far);
  });

  it('takes a message at the urgency of its most urgent target', () => {
    const events = [ev('kab', 'area'), ev('missile', 'in')];
    expect(urgencyForEvents(events)).toBe(threatUrgency(ev('missile', 'in')));
  });
});

describe('quietAtNight', () => {
  it('keeps launch counts quiet in every mode', () => {
    expect(quietAtNight('uav', 'standard')).toBe(true);
    expect(quietAtNight('uav', 'max')).toBe(true);
  });

  it('in calm mode also quietens carriers taking off, never ballistics or MiG-31K', () => {
    expect(quietAtNight('strategic', 'calm')).toBe(true);
    expect(quietAtNight('kalibr', 'calm')).toBe(true);
    expect(quietAtNight('strategic', 'standard')).toBe(false);
    expect(quietAtNight('ballistic', 'calm')).toBe(false);
    expect(quietAtNight('mig31k', 'calm')).toBe(false);
  });
});

describe('isSuperseded', () => {
  const states = (map) => (key) => map[key] ?? null;

  it('withholds «тривога» once the all-clear for the region was confirmed after it', () => {
    const meta = { kind: 'alert', region: 'c:київ', active: true };
    expect(isSuperseded({ meta, createdAt: 1000 }, { alertState: states({ 'c:київ': { confirmed: false, at: 2000 } }) })).toBe(true);
    expect(isSuperseded({ meta, createdAt: 1000 }, { alertState: states({ 'c:київ': { confirmed: true, at: 900 } }) })).toBe(false);
  });

  it('withholds «відбій» once the alert is back on', () => {
    const meta = { kind: 'alert', region: 'c:київ', active: false };
    expect(isSuperseded({ meta, createdAt: 1000 }, { alertState: states({ 'c:київ': { confirmed: true, at: 2000 } }) })).toBe(true);
    expect(isSuperseded({ meta, createdAt: 1000 }, { alertState: states({ 'c:київ': { confirmed: false, at: 1000 } }) })).toBe(false);
  });

  // No knowledge is not a reason to stay silent.
  it('sends when the current state is unknown or the message carries no meta', () => {
    expect(isSuperseded({ meta: { kind: 'alert', region: 'c:київ', active: true }, createdAt: 1 }, { alertState: states({}) })).toBe(false);
    expect(isSuperseded({ meta: null, createdAt: 1 }, {})).toBe(false);
    expect(isSuperseded({ meta: { kind: 'threat', ids: ['a'] }, createdAt: 1 }, { targetsGone: null })).toBe(false);
  });

  it('withholds a target message only when it is told that its targets are gone', () => {
    const meta = { kind: 'threat', ids: ['a', 'b'] };
    const asked = [];
    const targetsGone = (ids, when) => { asked.push([ids, when]); return ids.includes('b'); };
    expect(isSuperseded({ meta, createdAt: 5 }, { targetsGone })).toBe(true);
    expect(asked).toEqual([[['a', 'b'], { since: 5 }]]);
    expect(isSuperseded({ meta: { kind: 'threat', ids: ['a'] }, createdAt: 5 }, { targetsGone })).toBe(false);
    expect(isSuperseded({ meta: { kind: 'threat', ids: [] }, createdAt: 5 }, { targetsGone: () => true })).toBe(false);
  });
});

describe('formatCatchUp', () => {
  const region = { name: 'Київ', cacheKey: 'c:київ' };

  it('says a warning was late and what holds now', () => {
    const text = stripHtml(formatCatchUp({ region, statusLine: '🔴 Зараз у регіоні тривога з 03:10.', inRegion: 1, near: 2 }));
    expect(text).toContain('Київ');
    expect(text).toContain('не вдалося доставити вчасно');
    expect(text).toContain('Зараз у регіоні тривога з 03:10');
    expect(text).toContain('у регіоні 1');
    expect(text).toContain('поблизу 2');
  });

  it('is null when there is nothing left to say', () => {
    expect(formatCatchUp({ region, statusLine: '🟢 Зараз тривоги немає.', inRegion: 0, near: 0, alertActive: false })).toBeNull();
    expect(formatCatchUp({ region, statusLine: '', inRegion: 0, near: 0 })).toBeNull();
  });
});

describe('createCatchUpGate', () => {
  it('allows one catch-up per chat and region inside the window', () => {
    let clock = 0;
    const gate = createCatchUpGate({ windowMs: 60_000, now: () => clock });
    expect(gate.allow('1', 'c:київ')).toBe(true);
    expect(gate.allow('1', 'c:київ')).toBe(false);
    expect(gate.allow('1', 'o:київська')).toBe(true);
    expect(gate.allow('2', 'c:київ')).toBe(true);
    clock = 60_000;
    expect(gate.allow('1', 'c:київ')).toBe(true);
  });
});

describe('a queued message of an attack', () => {
  const item = { chatId: 7, meta: { kind: 'attack', attack: 'a-1', step: 2 }, createdAt: 0 };

  it('is withheld once the chat was told a higher step', () => {
    const attackStep = vi.fn(() => 3);
    expect(isSuperseded(item, { attackStep })).toBe(true);
    expect(attackStep).toHaveBeenCalledWith(7, 'a-1');
  });

  it('goes out at its own step, for another attack, and when nothing is known', () => {
    expect(isSuperseded(item, { attackStep: () => 2 })).toBe(false);
    expect(isSuperseded(item, { attackStep: () => null })).toBe(false);
    expect(isSuperseded(item, {})).toBe(false);
  });
});
