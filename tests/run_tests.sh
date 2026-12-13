#!/bin/bash
# Rebuilds the player and test games, runs them headless and checks the logic results.
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
# az3ds = a headless Azahar wrapper (not included); point AZ3DS at it
A=${AZ3DS:-az3ds.exe}
SD=$(cygpath -u "$APPDATA")/Azahar/sdmc
cd $ROOT
./dkp.sh $ROOT/runtime "make 2>&1 | grep -E 'error' ; true"
cp runtime/pbplayer.elf app/tools/
node tests/make_tests.js >/dev/null
for t in ${@:-basic logic}; do node app/compiler/package.js tests/$t.sb3 tests/out >/dev/null; done
rm -f "$SD/3ds/PocketBlocks/PB Test Logic/save.txt"
if [[ " ${@:-basic logic} " == *" pen_touch "* ]]; then
  # touching color against the pen: positions where a probe touches red pen lines (see pentouch in make_tests.js)
  PT="$SD/3ds/PocketBlocks/PB Test Pen Touch/save.txt"; rm -f "$PT"
  $A start "$(cygpath -m "$ROOT")/tests/out/PB Test Pen Touch.3dsx" >/dev/null
  $A do "wait 9000" >/dev/null
  got=$(sed 's/^result=//' "$PT" 2>/dev/null)
  if [ "$got" == " 117 118 119 120 121 b-63 b-62 b-61 b-60 b-59 | x 58 59 60 61 62" ]; then echo "PEN TOUCH: pass"; else echo "PEN TOUCH: got '$got'"; fi
fi
if [[ " ${@:-basic logic} " == *" logic "* ]]; then
  $A start "$(cygpath -m "$ROOT")/tests/out/PB Test Logic.3dsx" >/dev/null
  $A do "wait 6000" "shot both $(cygpath -m "$ROOT")/tests/out/logic.png" >/dev/null
  $A status | head -1
  got=$(sed 's/^result=//' "$SD/3ds/PocketBlocks/PB Test Logic/save.txt")
  exp=$(cat tests/expected_logic.txt)
  if [ "$got" == "$exp" ]; then echo "LOGIC: all checks pass"; else
    echo "LOGIC: differences (expected | got):"
    diff <(echo "$exp" | tr ' ' '\n') <(echo "$got" | tr ' ' '\n') || true
  fi
fi
