#!/usr/bin/env bash
# Repro: entwine convert crashes on EPT 1.1 (ODM 3.6.2 / enthine ODM branch 0cf9574)
#
# Usage (inside the opendronemap/nodeodm container):
#   docker exec -it nodeodm-cpu bash /path/to/repro.sh \
#     /var/www/data/<task-uuid>/odm_georeferencing/odm_georeferenced_model.laz
#
# Expected without fix: type_error.302 + double free + core dump from `entwine convert`
# Then verifies the py3dtiles workaround produces tileset.json + pnts.

set -uo pipefail

LAZ="${1:?usage: repro.sh <path-to-odm_georeferenced_model.laz>}"
WORK="${2:-/tmp/entwine-repro}"

echo "== environ =="
entwine --version 2>&1 | head -3 || true
pdal --version 2>&1 | head -2 || true
python3 -V

rm -rf "$WORK"
mkdir -p "$WORK/build-tmp"

echo
echo "== 1) build EPT with entwine =="
entwine build --threads 4 --tmp "$WORK/build-tmp" \
  -i "$LAZ" -o "$WORK/ept" -r EPSG:4978
echo "build exit: $?"

echo
echo "== 2) entwine convert (BUG: expected to fail) =="
entwine convert -i "$WORK/ept" -o "$WORK/pc"
CONV_EXIT=$?
echo "convert exit: $CONV_EXIT"
if [ -f "$WORK/pc/tileset.json" ]; then
  echo "UNEXPECTED: tileset.json produced — bug may be fixed."
else
  echo "REPRODUCED: no tileset.json produced."
fi

echo
echo "== 3) py3dtiles workaround =="
if ! command -v py3dtiles >/dev/null 2>&1; then
  pip3 install "py3dtiles[las]" lazrs
fi
py3dtiles convert "$LAZ" \
  --out "$WORK/pc-py3dtiles" \
  --srs_out 4978 \
  --color_scale 256 \
  --overwrite
echo "py3dtiles exit: $?"
ls -la "$WORK/pc-py3dtiles" 2>/dev/null | head -10

echo
echo "== summary =="
[ -f "$WORK/pc/tileset.json" ] && echo "entwine convert: OK" || echo "entwine convert: FAILED (reproduced)"
[ -f "$WORK/pc-py3dtiles/tileset.json" ] && echo "py3dtiles: OK" || echo "py3dtiles: FAILED"
