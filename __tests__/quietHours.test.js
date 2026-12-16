/**
 * Night silence must follow Kyiv's clock, not the server's: the bot runs in
 * UTC, and an hour off means a launch count buzzing at 1 a.m. in Kyiv.
 */
import { describe, it, expect } from 'vitest';

import { DEFAULT_QUIET_HOURS, parseQuietHours, kyivHour, isQuietHour } from '../neptun/quietHours.js';

describe('parseQuietHours', () => {
  it('defaults to 23–07 when unset', () => {
    expect(parseQuietHours(undefined)).toEqual(DEFAULT_QUIET_HOURS);
    expect(parseQuietHours('')).toEqual({ start: 23, end: 7 });
  });

  it('reads a range and can be switched off', () => {
    expect(parseQuietHours('22-6')).toEqual({ start: 22, end: 6 });
    expect(parseQuietHours('0:00-6:00')).toEqual({ start: 0, end: 6 });
    expect(parseQuietHours('off')).toBeNull();
    expect(parseQuietHours('NONE')).toBeNull();
  });

  it('falls back to the default on a typo rather than going loud at night', () => {
    expect(parseQuietHours('23to7')).toEqual(DEFAULT_QUIET_HOURS);
    expect(parseQuietHours('25-7')).toEqual(DEFAULT_QUIET_HOURS);
    expect(parseQuietHours('7-7')).toEqual(DEFAULT_QUIET_HOURS);
  });
});

describe('isQuietHour', () => {
  // 16 Dec 2026: Kyiv is UTC+2.
  const at = (utc) => Date.parse(`2026-12-16T${utc}:00Z`);

  it('uses Kyiv time', () => {
    expect(kyivHour(at('22:30'))).toBe(0);
    expect(kyivHour(at('10:00'))).toBe(12);
  });

  it('wraps past midnight', () => {
    expect(isQuietHour(at('21:00'))).toBe(true);  // 23:00 Kyiv
    expect(isQuietHour(at('04:59'))).toBe(true);  // 06:59 Kyiv
    expect(isQuietHour(at('05:00'))).toBe(false); // 07:00 Kyiv
    expect(isQuietHour(at('20:59'))).toBe(false); // 22:59 Kyiv
  });

  it('handles a range within one day and "off"', () => {
    expect(isQuietHour(at('23:00'), { start: 0, end: 6 })).toBe(true);
    expect(isQuietHour(at('05:00'), { start: 0, end: 6 })).toBe(false);
    expect(isQuietHour(at('23:00'), null)).toBe(false);
  });
});
