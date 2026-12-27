#!/usr/bin/env bash
# Rebuilds neptun/boundaries/ from the OCHA set; see the README there.
#
#   scripts/build-boundaries.sh <directory with the unpacked ukr_admin*.geojson>
set -euo pipefail

source_dir=${1:?usage: scripts/build-boundaries.sh <directory with ukr_admin2.geojson>}
input=$(cd "$source_dir" && pwd)/ukr_admin2.geojson
out=$(cd "$(dirname "$0")/.." && pwd)/neptun/boundaries
mkdir -p "$out"
# npx runs from our own directory, never from beside the downloaded files.
cd "$out"

# Everything comes out of the one raion file, simplified once: oblasts and the
# country dissolved from the same arcs cannot leave slivers between neighbours.
# Київ and Севастополь are rows of it too; they make their own oblast-level
# features and are then left out of the raions.
npx --yes mapshaper@0.6 -i "$input" name=source \
  -simplify weighted 3% keep-shapes \
  -clean \
  -each 'city = adm1_name1 === "Київ" || adm1_name1 === "Севастополь"' \
  -each 'oblast = adm1_name1 === "Київ" ? "м. київ" : adm1_name1.toLowerCase()' \
  -filter '!city' + name=raions \
  -each 'key = adm2_name1.toLowerCase(), rayon = /зона/i.test(adm2_name1) ? adm2_name1 : adm2_name1 + " район"' target=raions \
  -filter-fields key,rayon,oblast target=raions \
  -dissolve oblast copy-fields=adm1_name1 + name=oblasts target=source \
  -each 'key = oblast, region = adm1_name1 === "Київ" ? "м. Київ" : adm1_name1 === "Севастополь" || /Республіка/.test(adm1_name1) ? adm1_name1 : adm1_name1 + " область"' target=oblasts \
  -filter-fields key,region target=oblasts \
  -dissolve + name=ukraine target=source \
  -each 'name = "Україна"' target=ukraine \
  -o raions.geojson format=geojson precision=0.0001 target=raions \
  -o oblasts.geojson format=geojson precision=0.0001 target=oblasts \
  -o ukraine.geojson format=geojson precision=0.0001 target=ukraine
