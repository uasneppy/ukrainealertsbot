/**
 * Web fonts for the map, inlined as @font-face data URLs.
 *
 * Exo 2 (titles, names) and IBM Plex Mono (numbers, labels) come from the
 * @fontsource packages — both SIL Open Font License. Only the Cyrillic and
 * Latin subsets at the weights the map uses are inlined, ~70 KB in all.
 *
 * Degrade, don't apologise: if a file is missing the CSS just leaves that face
 * out, and the page falls back to the system fonts the Dockerfile installs
 * (DejaVu / Liberation), which also cover Cyrillic.
 */

import fs from 'fs/promises';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

export const MAP_FONT_SANS = "'Exo 2', 'DejaVu Sans', 'Liberation Sans', sans-serif";
export const MAP_FONT_MONO = "'IBM Plex Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace";

const FACES = [
  { family: 'Exo 2', pkg: '@fontsource/exo-2', file: 'exo-2', weights: [500, 700] },
  { family: 'IBM Plex Mono', pkg: '@fontsource/ibm-plex-mono', file: 'ibm-plex-mono', weights: [500, 600] },
];

// Same ranges @fontsource ships for these subsets.
const SUBSETS = {
  cyrillic: 'U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116',
  latin: 'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD',
};

let _cssPromise = null;

/** @returns {Promise<string>} @font-face rules ('' if no font could be read) */
export function getMapFontCss() {
  if (!_cssPromise) {
    _cssPromise = (async () => {
      const rules = [];
      for (const face of FACES) {
        let dir;
        try {
          dir = require.resolve(`${face.pkg}/package.json`).replace(/package\.json$/, 'files/');
        } catch {
          continue; // package not installed — system font fallback
        }
        for (const weight of face.weights) {
          for (const [subset, range] of Object.entries(SUBSETS)) {
            try {
              const buf = await fs.readFile(`${dir}${face.file}-${subset}-${weight}-normal.woff2`);
              rules.push(`@font-face{font-family:'${face.family}';font-style:normal;font-weight:${weight};`
                + `font-display:block;src:url(data:font/woff2;base64,${buf.toString('base64')}) format('woff2');`
                + `unicode-range:${range};}`);
            } catch {
              // one missing file costs one face, not the render
            }
          }
        }
      }
      return rules.join('\n');
    })();
  }
  return _cssPromise;
}
