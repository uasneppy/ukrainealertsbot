/**
 * Reads the boundary GeoJSON that ships with the bot (neptun/boundaries/).
 * Nothing is downloaded: the outlines are what every map and every "is it over
 * us" check stands on, so no third party's outage may take them away.
 */

import fs from 'fs/promises';

const BOUNDARIES_DIR = new URL('./boundaries/', import.meta.url);

const read = async (name) =>
  JSON.parse(await fs.readFile(new URL(`${name}.geojson`, BOUNDARIES_DIR), 'utf8'));

/** The promise, not the value: callers arriving together share one read. */
let _cache = null;

/** @returns {Promise<{ ukraine: object, oblasts: object, raions: object }>} */
export function getGeoData() {
  _cache ??= Promise.all([read('ukraine'), read('oblasts'), read('raions')])
    .then(([ukraine, oblasts, raions]) => ({ ukraine, oblasts, raions }))
    .catch((err) => {
      _cache = null; // a failed read is not an answer to keep
      throw err;
    });
  return _cache;
}
