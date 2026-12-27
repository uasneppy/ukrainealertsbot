/**
 * Icons are read from disk on every render so they can be swapped without a
 * restart — which means a bad file in the folder must degrade to the built-in
 * silhouette rather than break the map.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';

import { loadThreatIcons, getIconsDir, BUILT_IN_ICONS_DIR } from '../neptun/threatIcons.js';

let dir;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'icons-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
  delete process.env.THREAT_ICONS_DIR;
});

describe('loadThreatIcons', () => {
  it('returns an empty map when the folder does not exist', async () => {
    await expect(loadThreatIcons(path.join(dir, 'nope'))).resolves.toEqual({});
  });

  it('loads supported image types as data URLs keyed by filename', async () => {
    await fs.writeFile(path.join(dir, 'uav.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await fs.writeFile(path.join(dir, 'missile.svg'), '<svg/>');

    const icons = await loadThreatIcons(dir);

    expect(Object.keys(icons).sort()).toEqual(['missile', 'uav']);
    expect(icons.uav).toMatch(/^data:image\/png;base64,/);
    expect(icons.missile).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(Buffer.from(icons.missile.split(',')[1], 'base64').toString()).toBe('<svg/>');
  });

  it('ignores unsupported extensions and directories', async () => {
    await fs.writeFile(path.join(dir, 'README.md'), '# not an icon');
    await fs.writeFile(path.join(dir, 'notes.txt'), 'hello');
    await fs.mkdir(path.join(dir, 'uav.png.d'));

    await expect(loadThreatIcons(dir)).resolves.toEqual({});
  });

  it('skips files larger than the 1 MB cap', async () => {
    await fs.writeFile(path.join(dir, 'kab.png'), Buffer.alloc(1_000_001));
    await fs.writeFile(path.join(dir, 'fpv.png'), Buffer.alloc(16));

    const icons = await loadThreatIcons(dir);

    expect(icons).not.toHaveProperty('kab');
    expect(icons).toHaveProperty('fpv');
  });

  it('lowercases the type and resolves duplicates alphabetically last', async () => {
    await fs.writeFile(path.join(dir, 'UAV.gif'), Buffer.from('gif'));
    await fs.writeFile(path.join(dir, 'uav.png'), Buffer.from('png'));

    const icons = await loadThreatIcons(dir);

    // uav.png sorts after UAV.gif, so the png wins.
    expect(icons.uav).toMatch(/^data:image\/png;base64,/);
  });

  it('honours THREAT_ICONS_DIR', async () => {
    process.env.THREAT_ICONS_DIR = dir;
    expect(getIconsDir()).toBe(dir);

    await fs.writeFile(path.join(dir, 'recon.webp'), Buffer.from('webp'));
    await expect(loadThreatIcons()).resolves.toHaveProperty('recon');
  });
});

describe('built-in silhouettes', () => {
  const KINDS = ['uav', 'jet', 'molniya', 'lancet', 'fpv', 'recon', 'missile', 'banderol', 'kh22', 'ballistic', 'kab', 'mig31k', 'unknown'];
  const decode = (url) => Buffer.from(url.split(',')[1], 'base64').toString();

  it('ships a drawing for every kind, with no text that needs a font', async () => {
    const icons = await loadThreatIcons(BUILT_IN_ICONS_DIR);
    expect(Object.keys(icons).sort()).toEqual([...KINDS].sort());
    for (const url of Object.values(icons)) expect(decode(url)).not.toContain('<text');
  });
});
