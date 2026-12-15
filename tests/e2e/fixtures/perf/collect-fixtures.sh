#!/usr/bin/env bash
# Rebuild the checked-in perf parser fixtures from a real sampling run.
#
# Requires: gcc, perf, timeout. Run from anywhere; paths are resolved from
# this script. The annotate/script captures and the perf.data replay fixture
# are all produced from the same hot_loop fixture, so a refresh stays
# internally consistent. Trace fixtures cannot be captured here because the
# sandbox has no tracefs; see trace-sample.txt for how that file is derived.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../../.." && pwd)"
OUT="$ROOT/src/perf/parsers/__tests__/fixtures/perf"
DATA="$ROOT/tests/e2e/fixtures/perf/perf-script.data"
TMP="${TMPDIR:-/tmp}/fx0"
mkdir -p "$TMP"
trap 'rm -f "$TMP/hot_loop" "$TMP/perf.data" "$TMP/script-all.txt"' EXIT

gcc -g -O0 -o "$TMP/hot_loop" "$ROOT/tests/e2e/fixtures/native/hot_loop.c"
perf record -e cycles:u -F 99 -g -o "$TMP/perf.data" -- timeout 2 "$TMP/hot_loop" >/dev/null
perf annotate -i "$TMP/perf.data" --stdio -l --symbol main > "$OUT/annotate-main.txt"
perf script -i "$TMP/perf.data" > "$TMP/script-all.txt"
awk 'BEGIN { RS = ""; ORS = "\n\n" } NR <= 20 { print }' \
  "$TMP/script-all.txt" > "$OUT/script-raw.txt"
cp "$TMP/perf.data" "$DATA"

echo "Refreshed: $OUT/annotate-main.txt, $OUT/script-raw.txt, $DATA"