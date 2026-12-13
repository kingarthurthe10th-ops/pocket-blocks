// Peer-to-peer test with two PC players and a local relay (no emulator):
//   node tests/p2p_pc_test.js
// Checks, for each case: both players connect, messages all arrive exactly once, shared values arrive,
// pings get measured, and the connection kind is what the case expects.
'use strict';
const path = require('path');
const { startRelay } = require(path.join(__dirname, '..', 'app', 'relay', 'server.js'));
const { PcNet } = require(path.join(__dirname, '..', 'app', 'net', 'pcnet.js'));

const sleep = ms => new Promise(r => setTimeout(r, ms));
const PORT = 47897;
const SERVER = '127.0.0.1:' + PORT;

async function runCase (name, optsA, optsB, expectKind, p2p = true, breakLater = false) {
	const relay = await startRelay(PORT, () => {});
	const a = new PcNet(optsA), b = new PcNet(optsB);
	const got = { a: [], b: [] };
	a.on('event', e => { if (e.kind === 'msg') got.a.push(e.text); });
	b.on('event', e => { if (e.kind === 'msg') got.b.push(e.text); });
	const sharedB = {};
	b.on('shared', e => { sharedB[e.name] = e.value; });
	const okA = await a.hostRoom('P2P Test', 'room1', 'online', 'Alice', SERVER, { p2p });
	const okB = await b.joinRoom('P2P Test', 'room1', 'online', 'Bob', SERVER, { p2p });
	await sleep(2500);   // introductions and punching
	let kindA = a.state().links.find(l => l[0] === 2), kindB = b.state().links.find(l => l[0] === 1);
	if (breakLater) b.opts.blockDirect = true;   // the direct link dies mid-game (e.g. the router forgets it)
	const N = 30;
	for (let i = 1; i <= N; i++) { a.send('a' + i, 0); b.send('b' + i, 1); a.setShared('x', String(i)); await sleep(30); }
	await sleep(breakLater ? 8000 : 4000);   // resends, and the relay taking over where needed
	if (breakLater) { kindA = a.state().links.find(l => l[0] === 2); kindB = b.state().links.find(l => l[0] === 1); }
	const pingA = a.state().links.find(l => l[0] === 2), pingB = b.state().links.find(l => l[0] === 1);
	const want = n => Array.from({ length: N }, (_, i) => n + (i + 1));
	const exactlyOnce = (list, n) => want(n).every(m => list.filter(x => x === m).length === 1) && list.length === N;
	const res = {
		joined: okA && okB,
		kindA: kindA && kindA[1].kind, kindB: kindB && kindB[1].kind,
		bGotAll: exactlyOnce(got.b, 'a'), aGotAll: exactlyOnce(got.a, 'b'),
		counts: [got.b.length, got.a.length],
		sharedX: sharedB.x,
		pingA: pingA && pingA[1].ping, pingB: pingB && pingB[1].ping,
	};
	const pass = res.joined && res.kindA === expectKind && res.kindB === expectKind && res.bGotAll && res.aGotAll &&
		res.sharedX === String(N) && res.pingA > 0 && res.pingB > 0;
	console.log(`${pass ? 'PASS' : 'FAIL'} ${name}: ${JSON.stringify(res)}`);
	a.close(); b.close();
	await relay.close();
	await sleep(300);
	return pass;
}

(async () => {
	const results = [];
	results.push(await runCase('direct link', {}, {}, 'direct'));
	results.push(await runCase('router blocks direct links -> relay', {}, { blockDirect: true }, 'relay'));
	results.push(await runCase('direct turned off in settings -> relay', {}, {}, 'relay', false));
	results.push(await runCase('25% of direct packets lost', { dropRate: 0.25 }, { dropRate: 0.25 }, 'direct'));
	results.push(await runCase('direct link dies mid-game -> relay takes over', {}, {}, 'relay', true, true));
	console.log(results.every(Boolean) ? 'P2P PC TEST: all pass' : 'P2P PC TEST: FAILURES');
	process.exit(results.every(Boolean) ? 0 : 1);
})();
