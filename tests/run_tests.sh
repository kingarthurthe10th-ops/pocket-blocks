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
if [[ " ${@:-basic logic} " == *" logic "* ]]; then
  $A start "$ROOT/tests/out/PB Test Logic.3dsx" >/dev/null
  $A do "wait 6000" "shot both $ROOT/tests/out/logic.png" >/dev/null
  $A status | head -1
  got=$(sed 's/^result=//' "$SD/3ds/PocketBlocks/PB Test Logic/save.txt")
  exp=$(cat tests/expected_logic.txt)
  if [ "$got" == "$exp" ]; then echo "LOGIC: all checks pass"; else
    echo "LOGIC: differences (expected | got):"
    diff <(echo "$exp" | tr ' ' '\n') <(echo "$got" | tr ' ' '\n') || true
  fi
fi
