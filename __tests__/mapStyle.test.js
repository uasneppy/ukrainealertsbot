/**
 * The map's look: threat classes and kinds, their colours, which silhouette
 * each gets, and the inlined fonts. Rendering itself is covered by the preview script; these
 * pin the pieces the page is built from.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';

import { loadThreatIcons, BUILT_IN_ICONS_DIR } from '../neptun/threatIcons.js';
import {
  THREAT_COLORS, THREAT_EMOJI, THREAT_NAMES_UA, threatClass, threatKind, threatKindName,
} from '../neptun/threatMeta.js';
import { buildMapPayload, computeTypeMeta, MAP_COLORS } from '../neptun/mapRenderer.js';
import { getMapFontCss } from '../neptun/mapFonts.js';

describe('threatClass', () => {
  it('is the type for ordinary threats', () => {
    expect(threatClass({ type: 'uav', title: 'БпЛА' })).toBe('uav');
    expect(threatClass({ type: 'Missile' })).toBe('missile');
    expect(threatClass({})).toBe('unknown');
  });

  it('splits jet drones out of uav', () => {
    expect(threatClass({ type: 'uav', title: 'Реактивний БпЛА' })).toBe('jet');
    expect(threatClass({ type: 'uav', name: 'реактивні дрони' })).toBe('jet');
    // Only drones: a "реактивна" anything-else keeps its own type.
    expect(threatClass({ type: 'missile', title: 'Реактивна ракета' })).toBe('missile');
  });

  it('counts jets on their own legend line', () => {
    const meta = computeTypeMeta([
      { type: 'uav', title: 'БпЛА', count: 3 },
      { type: 'uav', title: 'Реактивний БпЛА' },
    ]);
    expect(meta.uav.count).toBe(3);
    expect(meta.jet).toMatchObject({ count: 1, name: THREAT_NAMES_UA.jet, color: THREAT_COLORS.jet });
  });
});

describe('class colours', () => {
  it('groups propeller drones, aviation, and keeps the rest apart', () => {
    expect(THREAT_COLORS.fpv).toBe(THREAT_COLORS.uav);
    expect(THREAT_COLORS.recon).toBe(THREAT_COLORS.uav);
    expect(THREAT_COLORS.mig31k).toBe(THREAT_COLORS.kab);
    const distinct = new Set(['uav', 'jet', 'missile', 'ballistic', 'kab', 'unknown'].map((c) => THREAT_COLORS[c]));
    expect(distinct.size).toBe(6);
  });

  it('never uses an alert fill colour for a threat', () => {
    const fills = [MAP_COLORS.redAlertFill, MAP_COLORS.yellowAlertFill].map((c) => c.toLowerCase());
    for (const color of Object.values(THREAT_COLORS)) expect(fills).not.toContain(color.toLowerCase());
  });
});

describe('silhouettes', () => {
  let dir;
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sil-')); });
  afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  it('prefers an .svg when a type has several files', async () => {
    await fs.writeFile(path.join(dir, 'uav.svg'), '<svg/>');
    await fs.writeFile(path.join(dir, 'uav.webp'), Buffer.from([1, 2, 3]));
    expect((await loadThreatIcons(dir)).uav).toMatch(/^data:image\/webp/); // default: last wins
    expect((await loadThreatIcons(dir, { preferExt: '.svg' })).uav).toMatch(/^data:image\/svg\+xml/);
  });

  it('an operator’s own icon replaces that kind alone', async () => {
    await fs.writeFile(path.join(dir, 'uav.svg'), '<svg id="mine"/>');
    await fs.writeFile(path.join(dir, 'kab.png'), Buffer.from('png'));
    const builtIn = await loadThreatIcons(BUILT_IN_ICONS_DIR);
    const none = { type: 'FeatureCollection', features: [] };
    process.env.THREAT_ICONS_DIR = dir;
    try {
      const { payload } = await buildMapPayload({
        threats: [
          { id: 'a', type: 'uav', title: 'БпЛА', lat: 50, lon: 31 },
          { id: 'b', type: 'uav', title: 'Реактивний БпЛА', lat: 49, lon: 32 },
          { id: 'c', type: 'uav', subtype: 'lancet', title: 'Ланцет', lat: 48, lon: 33 },
          { id: 'd', type: 'kab', title: 'КАБ', lat: 47, lon: 34 },
        ],
        geo: { ukraine: none, oblasts: none, raions: none },
      });
      const icons = payload.iconDataUrls;
      expect(Buffer.from(icons.uav.split(',')[1], 'base64').toString()).toBe('<svg id="mine"/>');
      expect(icons.jet).toBe(builtIn.jet);
      expect(icons.lancet).toBe(builtIn.lancet);
      expect(icons.kab).toMatch(/^data:image\/png/);
    } finally {
      delete process.env.THREAT_ICONS_DIR;
    }
  });
});

describe('threatKind', () => {
  it('gives a subtype its own kind only within the class that drawing belongs to', () => {
    expect(threatKind({ type: 'uav', subtype: 'molniya' })).toBe('molniya');
    expect(threatKind({ type: 'uav', subtype: 'lancet' })).toBe('lancet');
    expect(threatKind({ type: 'missile', subtype: 'banderol' })).toBe('banderol');
    expect(threatKind({ type: 'missile', subtype: 'kh22' })).toBe('kh22');
    expect(threatKind({ type: 'ballistic', subtype: 'kinzhal' })).toBe('ballistic');
    expect(threatKind({ type: 'ballistic', subtype: 'kh22' })).toBe('ballistic');
    expect(threatKind({ type: 'uav' })).toBe('uav');
  });

  it('«Герань-5» is drawn and counted with the other jets', () => {
    expect(threatKind({ type: 'uav', subtype: 'geran5', title: 'Реактивний БпЛА' })).toBe('jet');
  });

  it('names each shaped kind, and the rest as their class', () => {
    expect(['molniya', 'lancet', 'banderol', 'kh22', 'jet', 'uav'].map(threatKindName))
      .toEqual(['Молнія', 'Ланцет', 'Ракета «Бандероль»', 'Ракета Х-22', 'Реактивний БпЛА', 'БпЛА']);
    expect(threatKindName('shahed-x')).toBeUndefined();
  });

  it('counts a kind with a shape of its own on its own row, in its class colour', () => {
    const meta = computeTypeMeta([{ type: 'uav', count: 3 }, { type: 'uav', subtype: 'lancet' }, { type: 'missile', subtype: 'kh22' }]);
    expect(meta.uav.count).toBe(3);
    expect(meta.lancet).toMatchObject({ count: 1, name: 'Ланцет', color: THREAT_COLORS.uav, emoji: THREAT_EMOJI.uav });
    expect(meta.kh22).toMatchObject({ count: 1, name: 'Ракета Х-22', color: THREAT_COLORS.missile, emoji: THREAT_EMOJI.missile });
  });
});

describe('getMapFontCss', () => {
  it('inlines Exo 2 and IBM Plex Mono with Cyrillic', async () => {
    const css = await getMapFontCss();
    expect(css).toContain("font-family:'Exo 2'");
    expect(css).toContain("font-family:'IBM Plex Mono'");
    expect(css).toContain('U+0400-045F');
    expect(css).toMatch(/src:url\(data:font\/woff2;base64,/);
  });
});
