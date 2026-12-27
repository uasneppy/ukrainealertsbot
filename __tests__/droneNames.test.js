/**
 * Kontur tells a jet drone, a «Герань-5», a «Молнія» and a «Ланцет» from a
 * Shahed. Flattened to «БпЛА», a reader cannot tell the one that arrives in a
 * few minutes from the one that takes half an hour.
 */
import { describe, it, expect } from 'vitest';

import { createKonturMapper } from '../sources/konturThreats.js';
import { threatClass, threatDisplayName } from '../neptun/threatMeta.js';
import { buildRegionStatus } from '../neptun/regionContext.js';
import { resolveRegion } from '../neptun/regionResolver.js';
import { typicalSpeedKmh, projectPoint } from '../neptun/kinematics.js';
import { formatThreatNotification } from '../neptun/alertWatcher.js';
import { slimTarget } from '../neptun/mapScene.js';
import { describeNationalSituation } from '../neptun/whyContext.js';
import { buildEtaBoard, formatEtaBoard } from '../neptun/etaBoard.js';
import { stripHtml } from '../neptun/telegramFormat.js';

const T0 = Date.parse('2026-12-27T13:55:00Z');
const KYIV = resolveRegion('київ');

/** One Kontur drone entry as the rest of the bot sees it. */
const mapped = (type, { from = { lat: KYIV.lat, lon: KYIV.lon }, ...rest } = {}) => {
  const mapper = createKonturMapper({ now: () => T0 });
  mapper.observe('drones', [{
    threat_id: type,
    threat_type: type,
    timestamp: new Date(T0).toISOString(),
    current_position: from,
    target_position: null,
    ...rest,
  }], T0);
  return mapper.view().threats[0];
};

const described = (type) => buildRegionStatus({ region: KYIV, threats: [mapped(type)] }).threatsIn[0];

const NAMES = {
  Drone: 'БпЛА', StrikeUav: 'Молнія', JetUav: 'Реактивний БпЛА', Geran5: 'Герань-5',
  Lancet: 'Ланцет', ReconUav: 'Розвідник', Fpv: 'FPV-дрон',
};

describe('drone types by name', () => {
  it.each(Object.entries(NAMES))('%s is called «%s»', (type, name) => {
    expect(threatDisplayName(mapped(type))).toBe(name);
    expect(described(type).name).toBe(name);
  });

  it('keeps the class, and with it colour, speed and urgency', () => {
    expect(['Drone', 'StrikeUav', 'Lancet'].map((t) => threatClass(mapped(t)))).toEqual(['uav', 'uav', 'uav']);
    expect(['JetUav', 'Geran5'].map((t) => threatClass(mapped(t)))).toEqual(['jet', 'jet']);
    const geran = described('Geran5');
    expect(threatClass(geran)).toBe('jet');
    expect(typicalSpeedKmh(geran)).toBe(450);
  });

  it('hands the subtype on to a region entry, and no key when there is none', () => {
    expect(described('Geran5').subtype).toBe('geran5');
    expect(described('Drone')).not.toHaveProperty('subtype');
  });

  it('names a jet that only its title gives away', () => {
    expect(threatDisplayName({ type: 'uav', title: 'Реактивний БпЛА' })).toBe('Реактивний БпЛА');
  });

  it('a warning keeps its own words', () => {
    expect(threatDisplayName({ type: 'uav', subtype: 'geran5', advisory: true })).toBe('Загроза БпЛА');
  });

  it('a warning message and a map label carry the name', () => {
    const message = formatThreatNotification({ region: KYIV, events: [{ stage: 'near', threat: described('Geran5') }] });
    expect(message).toContain('<b>Герань-5 — ');
    expect(slimTarget(mapped('Lancet'), { focus: true }).labelName).toBe('Ланцет');
    // A jet is labelled by its own name too, not by its class.
    expect(slimTarget(mapped('Geran5'), { focus: true }).labelName).toBe('Герань-5');
  });

  it('«чому тривога» counts each kind apart', () => {
    const text = describeNationalSituation({ threats: [mapped('Drone', { count: 3 }), mapped('Geran5')] });
    expect(text).toContain('• БпЛА ×3');
    expect(text).toContain('• Герань-5 ×1');
  });

  it('«підліт» names the nearest drone when it is not a plain one', () => {
    const from = projectPoint(KYIV.lat, KYIV.lon, 0, 40);
    const board = (type) => stripHtml(formatEtaBoard(buildEtaBoard({
      threats: [mapped(type, { from })], region: KYIV, now: T0,
    })));
    expect(board('Geran5')).toContain('🛸 Найближчий БпЛА: Герань-5 · ~');
    expect(board('Drone')).toContain('🛸 Найближчий БпЛА: ~');
  });
});
