/**
 * A chat subscribed to both a city and its oblast must hear about one missile
 * once per stage, not once per region.
 */
import { describe, it, expect } from 'vitest';

import { createTargetDedupe } from '../neptun/targetDedupe.js';

const ev = (id, stage) => ({ stage, threat: { id } });

function make(windowMs = 10 * 60_000) {
  let clock = 1_000_000;
  const dedupe = createTargetDedupe({ windowMs, now: () => clock });
  return { dedupe, advance: (ms) => { clock += ms; } };
}

describe('createTargetDedupe', () => {
  it('passes a target once per chat at a given stage', () => {
    const { dedupe } = make();
    expect(dedupe.filter('1', [ev('m1', 'near')])).toHaveLength(1);
    expect(dedupe.filter('1', [ev('m1', 'near')])).toHaveLength(0);
    expect(dedupe.filter('2', [ev('m1', 'near')])).toHaveLength(1);
  });

  it('lets a later stage through but not an earlier one', () => {
    const { dedupe } = make();
    dedupe.filter('1', [ev('m1', 'near')]);
    expect(dedupe.filter('1', [ev('m1', 'area')])).toHaveLength(0);
    expect(dedupe.filter('1', [ev('m1', 'in')])).toEqual([ev('m1', 'in')]);
  });

  it('forgets after the window, and never holds back events without an id', () => {
    const { dedupe, advance } = make(60_000);
    dedupe.filter('1', [ev('m1', 'in')]);
    advance(60_000);
    expect(dedupe.filter('1', [ev('m1', 'in')])).toHaveLength(1);
    const anon = { stage: 'near', threat: {} };
    expect(dedupe.filter('1', [anon, anon])).toHaveLength(2);
  });

  // The watcher's stages grew: «на курсі, ще далеко» comes before
  // «наближається», and a named destination sits between that and «над».
  it('orders the stages far < near < dest < in', () => {
    const { dedupe } = make();
    expect(dedupe.filter('1', [ev('m1', 'far')])).toHaveLength(1);
    expect(dedupe.filter('1', [ev('m1', 'near')])).toHaveLength(1);
    expect(dedupe.filter('1', [ev('m1', 'far')])).toHaveLength(0);
    expect(dedupe.filter('1', [ev('m1', 'dest')])).toHaveLength(1);
    expect(dedupe.filter('1', [ev('m1', 'near')])).toHaveLength(0);
    expect(dedupe.filter('1', [ev('m1', 'in')])).toHaveLength(1);
  });

  // "Told" has to mean delivered: a message that expired in the queue must
  // not silence the next region's warning about the same missile.
  it('forgets what a chat was never actually sent', () => {
    const { dedupe } = make();
    const fresh = dedupe.filter('1', [ev('m1', 'near'), ev('m2', 'near')]);
    dedupe.forget('1', fresh);
    expect(dedupe.filter('1', [ev('m1', 'near')])).toHaveLength(1);
  });

  it('keeps a later stage that was delivered when an earlier message is forgotten', () => {
    const { dedupe } = make();
    const first = dedupe.filter('1', [ev('m1', 'near')]);
    dedupe.filter('1', [ev('m1', 'in')]);
    dedupe.forget('1', first);
    expect(dedupe.filter('1', [ev('m1', 'in')])).toHaveLength(0);
    expect(dedupe.filter('1', [ev('m1', 'near')])).toHaveLength(0);
  });
});
