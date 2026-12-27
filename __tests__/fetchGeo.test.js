/**
 * The boundaries are part of the bot, not a download, so what is pinned here is
 * the files themselves: every key the resolver and the alerts match on has to
 * be in them, and every city has to lie where its keys say it does.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

import { getGeoData } from '../neptun/fetchGeo.js';
import { pointInFeature } from '../neptun/regionContext.js';
import { __testables } from '../neptun/regionResolver.js';

const { OBLAST_DEFS, CITY_DEFS } = __testables;

// Київ and Севастополь are alert units of their own, with no oblast definition.
const ALL_OBLAST_KEYS = [...OBLAST_DEFS.map((def) => def.geoKey), 'м. київ', 'севастополь'];

const byKey = (collection) => new Map(collection.features.map((f) => [f.properties.key, f]));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('getGeoData', () => {
  it('ships 27 oblasts and 137 raions under the keys the bot uses', async () => {
    const geo = await getGeoData();

    expect(geo.ukraine.features).toHaveLength(1);
    expect(geo.ukraine.features[0].properties).toEqual({ name: 'Україна' });
    expect(geo.oblasts.features).toHaveLength(27);
    expect(geo.raions.features).toHaveLength(137);

    const oblasts = byKey(geo.oblasts);
    for (const key of ALL_OBLAST_KEYS) expect([...oblasts.keys()]).toContain(key);
    // `region` is the name the rest of the bot has always been given.
    expect(oblasts.get('харківська').properties.region).toBe('Харківська область');
    expect(oblasts.get('автономна республіка крим').properties.region).toBe('Автономна Республіка Крим');
    expect(oblasts.get('м. київ').properties.region).toBe('м. Київ');
    expect(oblasts.get('севастополь').properties.region).toBe('Севастополь');

    const raions = byKey(geo.raions);
    expect(raions.size).toBe(137); // no two raions share a key
    expect(raions.has('київ')).toBe(false); // the two cities are oblast-level units only
    expect(raions.has('севастополь')).toBe(false);
    expect(raions.get('харківський').properties).toEqual({
      key: 'харківський', rayon: 'Харківський район', oblast: 'харківська',
    });
    for (const { properties } of raions.values()) expect(oblasts.has(properties.oblast)).toBe(true);
  });

  it('knows the raion of every city by its current name', async () => {
    const raions = byKey((await getGeoData()).raions);

    for (const city of CITY_DEFS) {
      if (city.raionKey) expect(raions.has(city.raionKey), `${city.name}: ${city.raionKey}`).toBe(true);
    }
  });

  it('puts each city inside its own oblast and raion', async () => {
    const geo = await getGeoData();
    const oblasts = byKey(geo.oblasts);
    const raions = byKey(geo.raions);
    const inside = (city, feature) => pointInFeature(city.lat, city.lon, feature);

    for (const city of CITY_DEFS) {
      expect(inside(city, oblasts.get(city.oblastGeoKey)), `${city.name} in ${city.oblastGeoKey}`).toBe(true);
      if (city.raionKey) {
        expect(inside(city, raions.get(city.raionKey)), `${city.name} in ${city.raionKey}`).toBe(true);
        expect(raions.get(city.raionKey).properties.oblast).toBe(city.oblastGeoKey);
      }
    }
  });

  it('needs no network', async () => {
    const offline = vi.fn(async () => {
      throw new Error('no network');
    });
    vi.stubGlobal('fetch', offline);
    vi.resetModules(); // a fresh module has nothing cached yet
    const fresh = await import('../neptun/fetchGeo.js');

    await expect(fresh.getGeoData()).resolves.toHaveProperty('raions.features');
    expect(offline).not.toHaveBeenCalled();
  });

  it('reads the files once', async () => {
    const first = await getGeoData();

    expect(await getGeoData()).toBe(first);
  });
});
