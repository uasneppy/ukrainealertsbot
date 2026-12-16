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
});
