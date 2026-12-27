import { describe, it, expect } from 'vitest';
import { createTargetPresence } from '../neptun/targetPresence.js';

// Whether a queued target warning may be withheld because its targets are
// gone. The sender asks just before a message goes out, so a wrong "gone"
// here is a warning nobody receives.

const T0 = 1_000_000;
const api = (ids, at) => ({ ids, at, authoritative: true });
const stream = (ids, at) => ({ ids, at, authoritative: false });

describe('createTargetPresence', () => {
  it('knows nothing before an authoritative read, and not knowing is never gone', () => {
    const presence = createTargetPresence();
    expect(presence.gone(['m1'], { since: T0 })).toBe(false);
    presence.observe(stream([], T0 + 60_000));
    expect(presence.gone(['m1'], { since: T0 })).toBe(false);
  });

  // The review finding: the socket missed an upsert, its heartbeats kept it
  // "fresh", and the reconciling REST read was the only source that had the
  // missile. Its warning was thrown away as stale the moment it was queued.
  it('does not call a target gone that only the REST read lists', () => {
    const presence = createTargetPresence();
    presence.observe(api(['m1'], T0));
    presence.observe(stream([], T0 + 1_000));
    presence.observe(stream([], T0 + 20_000));
    expect(presence.gone(['m1'], { since: T0 })).toBe(false);
  });

  it('calls it gone once an authoritative read, taken well after it was last listed, lacks it', () => {
    const presence = createTargetPresence({ settleMs: 10_000 });
    presence.observe(api(['m1'], T0));
    presence.observe(api([], T0 + 30_000));
    expect(presence.gone(['m1'], { since: T0 })).toBe(true);
  });

  // REST can lag the socket by seconds: a read that lacks a target the socket
  // listed a moment ago is the lag, not the target's end.
  it('does not take an authoritative read that came too soon as proof', () => {
    const presence = createTargetPresence({ settleMs: 10_000 });
    presence.observe(stream(['m1'], T0));
    presence.observe(api([], T0 + 2_000));
    expect(presence.gone(['m1'], { since: T0 })).toBe(false);
    presence.observe(api([], T0 + 32_000));
    expect(presence.gone(['m1'], { since: T0 })).toBe(true);
  });

  it('keeps a target alive while any source still lists it', () => {
    const presence = createTargetPresence({ settleMs: 10_000 });
    presence.observe(api(['m1'], T0));
    presence.observe(api([], T0 + 30_000));
    presence.observe(stream(['m1'], T0 + 31_000));
    expect(presence.gone(['m1'], { since: T0 })).toBe(false);
  });

  it('needs the read to be later than the message itself', () => {
    const presence = createTargetPresence({ settleMs: 10_000 });
    presence.observe(api([], T0));
    // Queued after that read: the read says nothing about it.
    expect(presence.gone(['m1'], { since: T0 + 5_000 })).toBe(false);
    presence.observe(api([], T0 + 20_000));
    expect(presence.gone(['m1'], { since: T0 + 5_000 })).toBe(true);
  });

  it('withholds a message only when every one of its targets is gone', () => {
    const presence = createTargetPresence({ settleMs: 10_000 });
    presence.observe(api(['a', 'b'], T0));
    presence.observe(api(['b'], T0 + 30_000));
    expect(presence.gone(['a', 'b'], { since: T0 })).toBe(false);
    expect(presence.gone(['a'], { since: T0 })).toBe(true);
    expect(presence.gone([], { since: T0 })).toBe(false);
  });

  it('forgets targets long gone instead of growing for ever', () => {
    const presence = createTargetPresence({ settleMs: 10_000, forgetMs: 60_000 });
    presence.observe(api(['a'], T0));
    presence.observe(api([], T0 + 120_000));
    expect(presence.size()).toBe(0);
    expect(presence.gone(['a'], { since: T0 })).toBe(true);
  });
});

describe('watching a source', () => {
  it('passes every snapshot through untouched and remembers what it listed', async () => {
    let at = T0;
    const presence = createTargetPresence({ settleMs: 10_000, now: () => at });
    const snapshots = [
      { threats: [{ id: 7 }], alerts: {}, source: 'live' },
      { threats: [], alerts: {}, source: 'stream' },
      null,
    ];
    const source = presence.watching({ get: async () => snapshots.shift() });

    const first = await source.get();
    expect(first.threats).toEqual([{ id: 7 }]);
    at = T0 + 15_000;
    expect(await source.get()).toMatchObject({ source: 'stream' });
    expect(await source.get()).toBeNull();
    // Listed by REST, missing only from the stream: still there.
    expect(presence.gone(['7'], { since: T0 })).toBe(false);
  });

  it('takes an absence only from a live read', async () => {
    let at = T0;
    const presence = createTargetPresence({ settleMs: 10_000, now: () => at });
    let snapshot = { threats: [{ id: 7 }], source: 'live' };
    const source = presence.watching({ get: async () => snapshot });
    await source.get();
    for (const name of ['api', 'live']) {
      at += 15_000;
      snapshot = { threats: [], source: name };
      await source.get();
      expect(presence.gone(['7'], { since: T0 })).toBe(name === 'live');
    }
  });

  it('lets a failing source fail', async () => {
    const presence = createTargetPresence();
    const source = presence.watching({ get: async () => { throw new Error('down'); } });
    await expect(source.get()).rejects.toThrow('down');
  });
});

// Kontur fails one list at a time: a read without `guided-bombs` says nothing
// about a bomb.
describe('a read with a missing endpoint proves nothing gone', () => {
  const read = (threats, missing = []) => ({ source: 'live', threats, missing });
  const bomb = { id: 'k1', endpoint: 'guided-bombs' };
  const rocket = { id: 'm1', endpoint: 'cruise-missiles' };
  const timed = () => {
    let clock = T0;
    let snapshot = null;
    const presence = createTargetPresence({ settleMs: 10_000, now: () => clock });
    const source = presence.watching({ get: async () => snapshot });
    return {
      presence,
      async read(threats, missing) {
        snapshot = read(threats, missing);
        await source.get();
        clock += 30_000;
      },
    };
  };

  it('keeps an id of a missing endpoint, and drops one of an endpoint that answered', async () => {
    const t = timed();
    await t.read([bomb, rocket]);
    await t.read([], ['guided-bombs']);
    expect(t.presence.gone(['k1'], { since: T0 })).toBe(false);
    expect(t.presence.gone(['m1'], { since: T0 })).toBe(true);
    await t.read([]);
    expect(t.presence.gone(['k1'], { since: T0 })).toBe(true);
  });

  it('says nothing about an id it never saw listed while anything is missing', async () => {
    const t = timed();
    await t.read([], ['drones']);
    expect(t.presence.gone(['old'], { since: T0 - 60_000 })).toBe(false);
    await t.read([]);
    expect(t.presence.gone(['old'], { since: T0 - 60_000 })).toBe(true);
  });

  it('remembers the endpoint when another source lists the id without one', async () => {
    const t = timed();
    await t.read([bomb]);
    t.presence.observe({ ids: ['k1'], at: T0 + 5_000 });
    await t.read([], ['cruise-missiles']);
    expect(t.presence.gone(['k1'], { since: T0 })).toBe(true);
  });
});
