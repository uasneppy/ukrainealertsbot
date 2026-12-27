# Boundaries

The outlines the bot draws and matches alerts and targets against. They ship
with it and are never downloaded at run time.

## Source and licence

"Ukraine – Subnational Administrative Boundaries", OCHA, from the Humanitarian
Data Exchange: <https://data.humdata.org/dataset/cod-ab-ukr> (HDX id
`cod-ab-ukr`), valid from 2026-11-11.

Licence: [Creative Commons Attribution for Intergovernmental Organisations
(CC BY-IGO)](https://creativecommons.org/licenses/by/3.0/igo/legalcode). The
files here are changed from the source: simplified, rounded to four decimal
places, oblasts and the country dissolved from the raions, properties renamed.

## Files

| File | Features | Properties |
| --- | --- | --- |
| `oblasts.geojson` | 27: 24 oblasts, Crimea, Київ, Севастополь | `key`, `region` |
| `raions.geojson` | 137, without Київ and Севастополь | `key`, `rayon`, `oblast` |
| `ukraine.geojson` | 1 | `name` |

`key` is the name in lower case without «область» / «район»; Київ is `м. київ`.
`oblast` is the `key` of the oblast a raion lies in.

## Rebuilding

Download the GeoJSON archive from the page above, unpack it into an empty
directory and run, from the repository root:

```bash
scripts/build-boundaries.sh <that directory>
```

The script holds the exact mapshaper commands (mapshaper 0.6, fetched by `npx`)
and reads only `ukr_admin2.geojson`. Then run `npm test -- fetchGeo`: it checks
that every key the bot uses is there and every city lies inside its own.
A raion renamed at the source shows up there.
