/**
 * The map's look: threat classes and their colours, nose-up silhouettes, and
 * the inlined fonts. Rendering itself is covered by the preview script; these
 * pin the pieces the page is built from.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';

import { loadThreatIcons } from '../neptun/threatIcons.js';
import { getDefaultSilhouetteDataUrls } from '../neptun/defaultIcons.js';
import { THREAT_COLORS, THREAT_NAMES_UA, threatClass } from '../neptun/threatMeta.js';
import { computeTypeMeta, MAP_COLORS } from '../neptun/mapRenderer.js';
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

  it('has a built-in nose-up glyph for every known type', () => {
    const sil = getDefaultSilhouetteDataUrls();
    for (const type of ['uav', 'fpv', 'missile', 'ballistic', 'kab', 'recon', 'mig31k', 'unknown']) {
      expect(sil[type]).toMatch(/^data:image\/svg\+xml;base64,/);
    }
    // The built-in ballistic and KAB glyphs point down; the silhouette flips them.
    const svg = Buffer.from(sil.kab.split(',')[1], 'base64').toString();
    expect(svg).toContain('rotate(180 32 32)');
  });

  it('ships nose-up svg icons for the directional types', async () => {
    const icons = path.resolve(import.meta.dirname, '..', 'icons');
    for (const type of ['missile', 'kab']) {
      const svg = await fs.readFile(path.join(icons, `${type}.svg`), 'utf8');
      expect(svg).toMatch(/<g transform="rotate\(/);
    }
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
