/**
 * NEPTUN re-issues a track under a new id when its sources regroup. Linking
 * the new id to the old track saves a repeated warning; a wrong link would
 * swallow a real second target, so the match is strict and the feature is off
 * unless switched on.
 */
import { describe, it, expect } from 'vitest';

import { linkTracks } from '../neptun/trackLinking.js';

const T = 1_000_000_000;
const old = (extra = {}) => ({ id: 'old', type: 'missile', lat: 49.5, lon: 30.5, heading: 0, lastSeenAt: T, ...extra });
const fresh = (extra = {}) => ({ id: 'new', type: 'missile', lat: 49.6, lon: 30.5, heading: 0, ...extra });

describe('linkTracks', () => {
  it('links a new id to a vanished track of the same type that could have flown there', () => {
    // 11 km further along the course, 30 s later: a cruise missile covers ~7 km.
    const links = linkTracks({ vanished: [old()], appeared: [fresh()], now: T + 30_000 });
    expect(links.get('new')).toBe('old');
  });

  it('does not link across types', () => {
    expect(linkTracks({ vanished: [old({ type: 'ballistic' })], appeared: [fresh()], now: T + 30_000 }).size).toBe(0);
  });

  it('does not link a point the old track could not have reached', () => {
    const farAway = fresh({ lat: 51.5 }); // ~220 km in 30 s
    expect(linkTracks({ vanished: [old()], appeared: [farAway], now: T + 30_000 }).size).toBe(0);
  });

  it('does not link a point behind a track with a known course', () => {
    const behind = fresh({ lat: 49.3 }); // 22 km back along the course
    expect(linkTracks({ vanished: [old()], appeared: [behind], now: T + 60_000 }).size).toBe(0);
  });

  it('does not link to a track that vanished long ago', () => {
    expect(linkTracks({ vanished: [old()], appeared: [fresh()], now: T + 10 * 60_000 }).size).toBe(0);
  });

  it('links each old track at most once, to the closest candidate', () => {
    const a = fresh({ id: 'a', lat: 49.58 });
    const b = fresh({ id: 'b', lat: 49.62 });
    const links = linkTracks({ vanished: [old()], appeared: [b, a], now: T + 30_000 });
    expect(links.size).toBe(1);
    expect(links.get('a')).toBe('old');
  });

  it('refuses when two old tracks fit equally — ambiguity means two targets', () => {
    const o1 = old({ id: 'o1', lat: 49.5, lon: 30.45 });
    const o2 = old({ id: 'o2', lat: 49.5, lon: 30.55 });
    const links = linkTracks({ vanished: [o1, o2], appeared: [fresh()], now: T + 30_000 });
    expect(links.size).toBe(0);
  });

  it('ignores tracks without a position', () => {
    expect(linkTracks({ vanished: [old({ lat: null, lon: null })], appeared: [fresh()], now: T + 30_000 }).size).toBe(0);
  });
});
