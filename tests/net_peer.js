// PC side of the network test: runs the relay and a tiny web server, then joins the 3DS game's room.
//   node tests/net_peer.js <online|wifi> [direct|block|lossy]
//   block = act like a router that never lets direct links through; lossy = lose 25% of direct packets
const http = require('http');
const path = require('path');
const { startRelay } = require(path.join(__dirname, '..', 'app', 'relay', 'server.js'));
const MODE = process.argv[2] || 'online';
const CASE = process.argv[3] || 'direct';
const { PcNet } = require(path.join(__dirname, '..', 'app', 'net', 'pcnet.js'));
(async () => {
  const relay = await startRelay(47899, s => console.log(s));
  http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":"web works"}'); }).listen(47898);
  const n = new PcNet(CASE === 'block' ? { blockDirect: true } : CASE === 'lossy' ? { dropRate: 0.25 } : {});
  const fromGame = [];
  n.on('event', e => { if (e.kind === 'msg') fromGame.push(e.text); if (e.kind !== 'msg' || !/^m\d+$/.test(e.text)) console.log('PC event', JSON.stringify(e)); });
  n.on('shared', e => console.log('PC shared', JSON.stringify(e)));
  for (let i = 0; i < 40; i++) {
    const rooms = await n.findRooms('PB Test Net', MODE, '127.0.0.1:47899');
    if (rooms.includes('pbtest')) break;
    await new Promise(r => setTimeout(r, 500));
  }
  const ok = await n.joinRoom('PB Test Net', 'pbtest', MODE, 'PCBot', '127.0.0.1:47899');
  console.log('PC joined:', ok, JSON.stringify(n.state()));
  n.setShared('y', 'hello');
  n.send('hi from pc', 0);
  await new Promise(r => setTimeout(r, 3000));
  for (let i = 1; i <= 10; i++) { n.send('n' + i, 0); await new Promise(r => setTimeout(r, 60)); }
  setTimeout(() => {
    const m = Array.from({ length: 10 }, (_, i) => 'm' + (i + 1));
    const once = m.every(x => fromGame.filter(y => y === x).length === 1);
    const link = (n.state().links || []).find(l => l[0] === 1);
    console.log(`PC got the game's 10 messages exactly once: ${once} (${fromGame.filter(x => /^m\d+$/.test(x)).length} arrived)`);
    console.log('PC link to player 1:', JSON.stringify(link && link[1]));
    console.log('PC done'); process.exit(0);
  }, 12000);
})();
