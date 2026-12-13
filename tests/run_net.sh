#!/bin/bash
# Network test: the 3DS game (headless emulator) hosts, a PC peer joins.
#   tests/run_net.sh [online|wifi] [direct|block|lossy]
ROOT=$(cd "$(dirname "$0")/.." && pwd)
# az3ds = a headless Azahar wrapper (not included); point AZ3DS at it
A=${AZ3DS:-az3ds.exe}
SAVE="$(cygpath -u "$APPDATA")/Azahar/sdmc/3ds/PocketBlocks/PB Test Net/save.txt"
cd $ROOT
./dkp.sh $ROOT/runtime "make 2>&1 | grep -E 'error' ; true"
cp runtime/pbplayer.elf app/tools/
MODE=${1:-online}
CASE=${2:-direct}
SB3=tests/nettest.sb3; [ "$MODE" == "wifi" ] && SB3=tests/nettest_wifi.sb3
node tests/make_tests.js >/dev/null
node app/compiler/package.js $SB3 tests/out >/dev/null
rm -f "$SAVE"
(node tests/net_peer.js $MODE $CASE > tests/out/net_peer.log 2>&1 &)
sleep 1
$A start "$(cygpath -m "$ROOT")/tests/out/PB Test Net.3dsx" >/dev/null
$A do "wait 24000" "shot both $(cygpath -m "$ROOT")/tests/out/net_${MODE}_${CASE}.png" >/dev/null
sleep 2
grep -v "PC shared" tests/out/net_peer.log
echo "3DS saved: $(cat "$SAVE")"
node tests/check_net.js "$SAVE" $MODE $CASE
