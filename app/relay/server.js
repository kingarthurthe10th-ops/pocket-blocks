// Pocket Blocks online relay. Games connect over TCP, make or join rooms, and the relay passes
// messages and shared player variables between everyone in a room.
// It also introduces players for direct (peer-to-peer) links: each game reports itself over UDP on the
// same port number, the relay tells the room each player's public and home-network address, and the
// games punch through their routers to reach each other. Players whose routers don't allow that keep
// going through the relay (shared values and pings over UDP when possible, messages over TCP).
// Run on its own:  node server.js [port]     (default port 47820, TCP and UDP)
'use strict';
const net = require('net');
const dgram = require('dgram');
const crypto = require('crypto');

const DEFAULT_PORT = 47820;
const MAXP = 16;
const MAX_FRAME = 64 * 1024;
const MAX_ROOMS = 1000;
const IDLE_MS = 30000;
const UDP_FRESH_MS = 30000;   // a player's UDP address counts as working this long after it was last heard
const PK = { HELLO: 1, WELCOME: 2, JOIN: 3, LEAVE: 4, MSG: 5, SHARED: 6, PING: 7, BYE: 8, ACK: 9, ERROR: 10, CREATE: 20, JOINROOM: 21, LIST: 22, ROOMS: 23,
	UDPHELLO: 24, P2PINFO: 25, UDPOK: 26, PEERADDR: 27, PUNCH: 28, PUNCHACK: 29, PONG: 30 };

// a TCP frame: u32 length, then the packet
function packet (type, from, to, payload = Buffer.alloc(0), seq = 0) {
	const b = Buffer.alloc(4 + 10 + payload.length);
	b.writeUInt32LE(10 + payload.length, 0);
	b.write('PB', 4, 'latin1');
	b[6] = type; b[7] = from; b[8] = to; b[9] = 0;
	b.writeUInt16LE(seq & 0xFFFF, 10);
	b.writeUInt16LE(Math.min(payload.length, 0xFFFF), 12);
	payload.copy(b, 14);
	return b;
}
// a UDP datagram: the packet alone
function datagram (type, from, to, payload = Buffer.alloc(0), seq = 0) {
	return packet(type, from, to, payload, seq).subarray(4);
}
const ipBytes = s => Buffer.from(String(s).replace(/^::ffff:/, '').split('.').map(n => Number(n) & 255));

function startRelay (port = DEFAULT_PORT, log = console.log) {
	// rooms: key = hash + '/' + lowercase name
	const rooms = new Map();
	const roomKey = (hash, name) => hash + '/' + name.toLowerCase();

	function roomList (hash) {
		const names = [];
		for (const r of rooms.values()) if (r.hash === hash) names.push(r.name);
		return names.slice(0, 31);
	}
	function welcome (room, you) {
		const parts = [Buffer.from([you, room.players.size])];
		for (const [num, c] of room.players) {
			const nm = Buffer.from(c.name, 'utf8').subarray(0, 31);
			parts.push(Buffer.from([num, nm.length]), nm);
		}
		return Buffer.concat(parts);
	}
	function parseJoin (d) {
		if (d.length < 5) return null;
		const hash = d.readUInt32LE(0), nl = d[4];
		const name = d.subarray(5, 5 + nl).toString('utf8') || 'Player';
		const room = d.subarray(5 + nl).toString('utf8').trim().slice(0, 63);
		return { hash, name: name.slice(0, 31), room };
	}
	function enter (c, room) {
		let num = 1;
		while (room.players.has(num)) num++;
		if (num > MAXP) { c.send(packet(PK.ERROR, 0, 0, Buffer.from('full'))); return; }
		c.room = room; c.num = num;
		room.players.set(num, c);
		c.send(packet(PK.WELCOME, 1, num, welcome(room, num)));
		// for direct links: the code this player reports itself with over UDP, and the room's key for punching
		const info = Buffer.alloc(8);
		info.writeUInt32LE(c.token, 0); info.writeUInt32LE(room.key32, 4);
		c.send(packet(PK.P2PINFO, 0, num, info));
		if (c.udp) introduce(c);
		const j = Buffer.concat([Buffer.from([num]), Buffer.from(c.name, 'utf8').subarray(0, 31)]);
		for (const [n, o] of room.players) if (o !== c) o.send(packet(PK.JOIN, 1, n, j));
		log(`relay: ${c.name} joined "${room.name}" as player ${num} (${room.players.size} there)`);
	}
	function leave (c) {
		const room = c.room;
		if (!room) return;
		room.players.delete(c.num);
		for (const [n, o] of room.players) o.send(packet(PK.LEAVE, 1, n, Buffer.from([c.num])));
		log(`relay: player ${c.num} left "${room.name}"`);
		if (room.players.size === 0) rooms.delete(room.key);
		c.room = null; c.num = 0;
	}

	// ---- direct links
	function addrPayload (o) {
		const b = Buffer.alloc(13);
		b[0] = o.num;
		ipBytes(o.udp.addr).copy(b, 1); b.writeUInt16LE(o.udp.port, 5);
		o.udp.local.copy(b, 7, 0, 4); b.writeUInt16LE(o.udp.localPort, 11);
		return b;
	}
	// tells a player and the rest of its room each other's addresses, so they can try to connect directly
	function introduce (c) {
		const room = c.room;
		if (!room || !c.udp) return;
		for (const [n, o] of room.players) {
			if (o === c || !o.udp) continue;
			o.send(packet(PK.PEERADDR, 0, n, addrPayload(c)));
			c.send(packet(PK.PEERADDR, 0, c.num, addrPayload(o)));
		}
	}
	const udpFresh = c => c.udp && Date.now() - c.udp.last < UDP_FRESH_MS;
	// passes a packet on to one player: over UDP if it's fast and the player can get it, else over TCP
	function deliver (o, type, from, to, d, seq, fast) {
		if (fast && udpFresh(o)) udp.send(datagram(type, from, to, d, seq), o.udp.port, o.udp.addr);
		else o.send(packet(type, from, to, d, seq));
	}
	function forward (c, type, to, d, seq, fast) {
		const room = c.room;
		if (!room) return;
		for (const [n, o] of room.players) {
			if (o === c) continue;
			if (to !== 0 && to !== n) continue;
			deliver(o, type, c.num, to, d, seq, fast);   // "from" is always the real sender
		}
	}
	function onUdp (b, rinfo) {
		if (b.length < 10 || b[0] !== 0x50 || b[1] !== 0x42) return;
		const type = b[2], to = b[4], seq = b.readUInt16LE(6);
		const d = b.subarray(10);
		if (type === PK.UDPHELLO) {
			if (d.length < 4) return;
			const c = byToken.get(d.readUInt32LE(0));
			if (!c) return;
			const local = d.length >= 10 ? Buffer.from(d.subarray(4, 8)) : Buffer.alloc(4);
			const localPort = d.length >= 10 ? d.readUInt16LE(8) : 0;
			const changed = !c.udp || c.udp.addr !== rinfo.address || c.udp.port !== rinfo.port ||
				!c.udp.local.equals(local) || c.udp.localPort !== localPort;
			c.udp = { addr: rinfo.address, port: rinfo.port, local, localPort, last: Date.now() };
			c.last = Date.now();
			udp.send(datagram(PK.UDPOK, 0, c.num, d.subarray(0, 4)), rinfo.port, rinfo.address);
			if (changed) {
				log(`relay: player ${c.num} reachable over UDP at ${rinfo.address}:${rinfo.port}`);
				introduce(c);
			}
			return;
		}
		// shared values and pings for players without a direct link: only from a known address
		const c = byUdp.get(rinfo.address + ':' + rinfo.port);
		if (!c || c.udp.addr !== rinfo.address || c.udp.port !== rinfo.port) return;
		c.udp.last = Date.now(); c.last = Date.now();
		if (type === PK.SHARED || ((type === PK.PING || type === PK.PONG) && to !== 0)) forward(c, type, to, d, seq, true);
	}

	function onPacket (c, b) {
		if (b.length < 10 || b[0] !== 0x50 || b[1] !== 0x42) return;
		const type = b[2], to = b[4];
		const d = b.subarray(10);
		switch (type) {
		case PK.LIST: {
			if (d.length < 4) return;
			c.send(packet(PK.ROOMS, 0, 0, Buffer.from(roomList(d.readUInt32LE(0)).join('\n'), 'utf8')));
			return;
		}
		case PK.CREATE: case PK.JOINROOM: {
			const j = parseJoin(d);
			if (!j || !j.room) { c.send(packet(PK.ERROR, 0, 0, Buffer.from('bad room'))); return; }
			leave(c);
			c.name = j.name;
			const key = roomKey(j.hash, j.room);
			let room = rooms.get(key);
			if (!room) {
				if (type === PK.JOINROOM) { c.send(packet(PK.ERROR, 0, 0, Buffer.from('no such room'))); return; }
				if (rooms.size >= MAX_ROOMS) { c.send(packet(PK.ERROR, 0, 0, Buffer.from('server full'))); return; }
				room = { key, hash: j.hash, name: j.room, players: new Map(), key32: crypto.randomBytes(4).readUInt32LE(0) };
				rooms.set(key, room);
				log(`relay: room "${j.room}" made`);
			}
			enter(c, room);
			return;
		}
		case PK.MSG: case PK.SHARED:
			forward(c, type, to, d, b.readUInt16LE(6), false);
			return;
		case PK.PING: case PK.PONG:
			if (to !== 0) forward(c, type, to, d, b.readUInt16LE(6), false);   // to 0 is just "still here"
			return;
		case PK.BYE: leave(c); return;
		default: return;
		}
	}

	const server = net.createServer(sock => {
		sock.setNoDelay(true);
		const c = { sock, name: 'Player', room: null, num: 0, buf: Buffer.alloc(0), last: Date.now(), udp: null };
		do c.token = crypto.randomBytes(4).readUInt32LE(0); while (!c.token || byToken.has(c.token));
		byToken.set(c.token, c);
		c.send = b => { if (!sock.destroyed) sock.write(b); };
		sock.on('data', chunk => {
			c.last = Date.now();
			c.buf = c.buf.length ? Buffer.concat([c.buf, chunk]) : chunk;
			while (c.buf.length >= 4) {
				const len = c.buf.readUInt32LE(0) & 0xFFFFFF;
				if (len > MAX_FRAME) { sock.destroy(); return; }
				if (c.buf.length < 4 + len) break;
				const frame = c.buf.subarray(4, 4 + len);
				c.buf = c.buf.subarray(4 + len);
				try { onPacket(c, frame); } catch (e) { log('relay: bad packet ' + e.message); }
			}
		});
		const gone = () => { leave(c); clients.delete(c); byToken.delete(c.token); };
		sock.on('close', gone);
		sock.on('error', () => {});
		clients.add(c);
	});
	const clients = new Set();
	const byToken = new Map();
	// UDP: one socket on the same port number
	const udp = dgram.createSocket('udp4');
	const byUdp = { get: key => { for (const c of clients) if (c.udp && c.udp.addr + ':' + c.udp.port === key) return c; return null; } };
	udp.on('message', (b, rinfo) => { try { onUdp(b, rinfo); } catch (e) { log('relay: bad UDP packet ' + e.message); } });
	udp.on('error', e => log('relay: UDP error ' + e.message));
	const timer = setInterval(() => {
		const now = Date.now();
		for (const c of clients) if (now - c.last > IDLE_MS) c.sock.destroy();
	}, 5000);
	server.on('close', () => { clearInterval(timer); try { udp.close(); } catch (e) { /* closed */ } });
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(port, () => {
			udp.once('error', e => log(`relay: no UDP on port ${port} (${e.message}); direct links are off`));
			udp.bind(port, () => {
				log(`Pocket Blocks relay listening on TCP and UDP port ${port}`);
			});
			resolve({
				server, port,
				stats: () => ({ rooms: rooms.size, players: clients.size }),
				close: () => new Promise(r => { for (const c of clients) c.sock.destroy(); server.close(() => r()); }),
			});
		});
	});
}

module.exports = { startRelay, DEFAULT_PORT, PK, packet };

if (require.main === module) {
	const port = parseInt(process.argv[2], 10) || DEFAULT_PORT;
	startRelay(port).catch(e => { console.error(e.message); process.exit(1); });
}
