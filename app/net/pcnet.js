// The PC side of Pocket Blocks networking, used when a game runs in the editor.
// Speaks the same protocol as the 3DS player (runtime/source/net.c):
//   same Wi-Fi: UDP port 47810, broadcast discovery, star network around the host (player 1)
//   online:     TCP to a relay (default port 47820), u32 length framing, plus direct UDP links between
//               players where their routers allow it (peer-to-peer, hole punching; see relay/server.js)
// "nearby" (3DS local wireless) has no PC equivalent, so the PC uses same Wi-Fi for it.
'use strict';
const dgram = require('dgram');
const net = require('net');
const os = require('os');
const { EventEmitter } = require('events');

const LAN_PORT = 47810;
const ONLINE_PORT = 47820;
const MAXP = 16;
const PK = { HELLO: 1, WELCOME: 2, JOIN: 3, LEAVE: 4, MSG: 5, SHARED: 6, PING: 7, BYE: 8, ACK: 9, ERROR: 10, CREATE: 20, JOINROOM: 21, LIST: 22, ROOMS: 23,
	UDPHELLO: 24, P2PINFO: 25, UDPOK: 26, PEERADDR: 27, PUNCH: 28, PUNCHACK: 29, PONG: 30 };
const GAME_TYPES = new Set([PK.MSG, PK.SHARED, PK.PING, PK.PONG, PK.ACK]);

function localIPv4 () {
	for (const list of Object.values(os.networkInterfaces())) {
		for (const a of list || []) if (a.family === 'IPv4' && !a.internal) return a.address;
	}
	return '0.0.0.0';
}
const ipBytes = s => Buffer.from(String(s).replace(/^::ffff:/, '').split('.').map(n => Number(n) & 255));
const ipString = b => [...b.subarray(0, 4)].join('.');

function fnv1a (s) {
	let h = 0x811c9dc5;
	for (const b of Buffer.from(String(s), 'utf8')) { h ^= b; h = Math.imul(h, 0x01000193) >>> 0; }
	return h >>> 0;
}

function build (type, from, to, flags, seq, payload) {
	const p = payload ? Buffer.from(payload) : Buffer.alloc(0);
	const b = Buffer.alloc(10 + p.length);
	b.write('PB', 0, 'latin1');
	b[2] = type; b[3] = from; b[4] = to; b[5] = flags;
	b.writeUInt16LE(seq & 0xFFFF, 6);
	b.writeUInt16LE(Math.min(p.length, 0xFFFF), 8);
	p.copy(b, 10);
	return b;
}

function broadcastAddresses () {
	const out = new Set(['255.255.255.255']);
	for (const list of Object.values(os.networkInterfaces())) {
		for (const a of list || []) {
			if (a.family !== 'IPv4' || a.internal) continue;
			const ip = a.address.split('.').map(Number), m = a.netmask.split('.').map(Number);
			out.add(ip.map((v, i) => (v & m[i]) | (~m[i] & 255)).join('.'));
		}
	}
	return [...out];
}

class PcNet extends EventEmitter {
	// opts (for tests): blockDirect = act like a router that never lets direct links through,
	// dropRate = lose this share of direct packets (both ways)
	constructor (opts = {}) {
		super();
		this.opts = opts;
		this.reset();
		this.timer = setInterval(() => this.tick(), 50);
	}
	reset () {
		this.mode = null;          // 'wifi' | 'online'
		this.host = false;
		this.connected = false;
		this.me = 0;
		this.room = '';
		this.hash = 0;
		this.peers = new Map();    // num -> {name, addr, port, seq, pend: Map(seq -> {buf, tries, next}), seen: [], lastSeen, lastPing}
		this.mine = new Map();     // my shared values: name -> {value, dirty}
		this.lastShared = 0; this.lastFull = 0; this.lastRelayPing = 0;
		this.rooms = [];
		this.p2p = true;           // try direct links in online rooms
		this.token = 0; this.roomKey = 0; this.srv = null; this.udpOk = false; this.lastUdpHello = 0; this.udpHelloTries = 0;
		this.msgId = 0; this.shSeq = 0; this.linkKey = '';
	}
	state () {
		const players = [];
		for (const [n, p] of this.peers) players.push([n, p.name]);
		if (this.connected && !this.peers.has(this.me)) players.push([this.me, this.myName]);
		players.sort((a, b) => a[0] - b[0]);
		const links = [];
		for (const [n, p] of this.peers) {
			if (n === this.me) continue;
			const kind = this.mode === 'online' ? (this.isDirect(n) ? 'direct' : 'relay') : 'local';
			links.push([n, { kind, ping: p.rtt ? Math.max(1, Math.round(p.rtt)) : 0 }]);   // 0 = not measured yet
		}
		return { connected: this.connected, me: this.me, players, links };
	}
	isDirect (n) { const p = this.peers.get(n); return !!(this.mode === 'online' && p && p.direct && p.daddr); }
	pushState () { this.emit('state', this.state()); }
	event (kind, from, text) { this.emit('event', { kind, from, text: String(text || '') }); }

	// ---------------------------------------------------------------- sockets
	openUdp (port) {
		return new Promise((resolve, reject) => {
			if (this.udp) { try { this.udp.close(); } catch (e) { /* closed */ } }
			const s = dgram.createSocket({ type: 'udp4', reuseAddr: port === LAN_PORT });
			s.on('error', e => { if (!s.bound) reject(e); });
			s.on('message', (msg, rinfo) => (this.mode === 'online' ? this.onP2p(msg, rinfo) : this.onUdp(msg, rinfo)));
			s.bind(port, () => { s.bound = true; s.setBroadcast(true); this.udp = s; resolve(s); });
		});
	}
	closeUdp () { if (this.udp) { try { this.udp.close(); } catch (e) { /* closed */ } this.udp = null; } }
	lanQuery () {
		const q = Buffer.alloc(8); q.write('PBKQ', 0, 'latin1'); q.writeUInt32LE(this.hash, 4);
		for (const a of broadcastAddresses()) { try { this.udp.send(q, LAN_PORT, a); } catch (e) { /* ignore */ } }
	}
	sendPk (peer, type, from, to, payload, reliable) {
		if (this.mode === 'online') {
			if (!this.tcp) return;
			const b = build(type, from, to, 0, 0, payload);
			const h = Buffer.alloc(4); h.writeUInt32LE(b.length, 0);
			this.tcp.write(Buffer.concat([h, b]));
			return;
		}
		const p = this.peers.get(peer);
		if (!p || !p.addr || !this.udp) return;
		let seq = 0, flags = 0;
		if (reliable) { p.seq = (p.seq + 1) & 0xFFFF || 1; seq = p.seq; flags = 1; }
		const b = build(type, from, to, flags, seq, payload);
		this.udp.send(b, p.port, p.addr);
		if (reliable) p.pend.set(seq, { buf: b, tries: 0, next: Date.now() + 250 });
	}
	newPeer (name, addr, port) {
		return { name: name || 'Player', addr, port, seq: 0, pend: new Map(), seen: [], lastSeen: Date.now(), lastPing: 0,
			rtt: 0, cand: [], daddr: null, direct: false, dseen: 0, punchUntil: 0, nextPunch: 0, nextRetry: 0,
			shSeq: 0, haveShSeq: false, msgSeen: [] };
	}

	// ---------------------------------------------------------------- online: direct links
	udpOut (buf, port, addr, direct) {
		if (!this.udp) return;
		if (direct && this.opts.dropRate && Math.random() < this.opts.dropRate) return;
		try { this.udp.send(buf, port, addr); } catch (e) { /* closed */ }
	}
	// through the relay to the players in `nums`: UDP for shared values and pings when the relay hears us, else TCP
	relayTo (nums, type, to, payload, seq, fast) {
		const others = [...this.peers.keys()].filter(n => n !== this.me);
		const need = nums.filter(n => others.includes(n));
		if (!need.length) return;
		const udp = fast && this.udpOk && this.srv && this.udp && (!payload || payload.length <= 1400);
		const dests = to !== 0 || need.length === others.length ? [to] : need;
		for (const dest of dests) {
			const b = build(type, this.me, dest, 0, seq, payload);
			if (udp) this.udpOut(b, this.srv.port, this.srv.addr, false);
			else if (this.tcp) { const h = Buffer.alloc(4); h.writeUInt32LE(b.length, 0); this.tcp.write(Buffer.concat([h, b])); }
		}
	}
	directReliable (n, type, to, payload, seq) {
		const p = this.peers.get(n);
		const b = build(type, this.me, to, 1, seq, payload);
		p.pend.set(seq, { buf: b, tries: 0, next: Date.now() + 200 });
		this.udpOut(b, p.daddr.port, p.daddr.addr, true);
	}
	directDown (n) {
		const p = this.peers.get(n);
		if (!p) return;
		p.direct = false;
		p.nextRetry = Date.now() + 10000;
		for (const pe of p.pend.values()) this.relayTo([n], pe.buf[2], n, pe.buf.subarray(10), pe.buf.readUInt16LE(6), false);
		p.pend.clear();
		this.pushState();
	}
	onP2p (msg, rinfo) {
		if (msg.length < 10 || msg[0] !== 0x50 || msg[1] !== 0x42) return;
		const type = msg[2];
		if (this.srv && rinfo.address === this.srv.addr && rinfo.port === this.srv.port) {
			if (type === PK.UDPOK) this.udpOk = true;
			else if (type === PK.SHARED || type === PK.PING || type === PK.PONG) this.handle(0, msg);
			return;
		}
		if (this.opts.blockDirect) return;
		if (this.opts.dropRate && Math.random() < this.opts.dropRate) return;
		if (type === PK.PUNCH || type === PK.PUNCHACK) {
			if (msg.length < 16) return;
			const key = msg.readUInt32LE(10), pf = msg[14], pt = msg[15];
			const p = this.peers.get(pf);
			if (!this.roomKey || key !== this.roomKey || pt !== this.me || !p || pf === this.me) return;
			p.daddr = { addr: rinfo.address, port: rinfo.port }; p.dseen = Date.now();
			if (type === PK.PUNCH) {
				const pl = Buffer.alloc(6); pl.writeUInt32LE(this.roomKey, 0); pl[4] = this.me; pl[5] = pf;
				this.udpOut(build(PK.PUNCHACK, this.me, pf, 0, 0, pl), rinfo.port, rinfo.address, true);
			} else if (!p.direct) { p.direct = true; this.pushState(); }
			return;
		}
		if (!GAME_TYPES.has(type)) return;
		let src = 0;
		for (const [n, p] of this.peers) if (p.daddr && p.daddr.addr === rinfo.address && p.daddr.port === rinfo.port) { src = n; break; }
		if (!src || src === this.me) return;
		const p = this.peers.get(src);
		p.dseen = Date.now();
		if (!p.direct) { p.direct = true; this.pushState(); }
		if (msg[5] & 1) {
			const ack = Buffer.alloc(2); ack.writeUInt16LE(msg.readUInt16LE(6), 0);
			this.udpOut(build(PK.ACK, this.me, src, 0, 0, ack), p.daddr.port, p.daddr.addr, true);
		}
		this.handle(src, msg);
	}
	sendUdpHello () {
		const pl = Buffer.alloc(10);
		pl.writeUInt32LE(this.token, 0);
		ipBytes(localIPv4()).copy(pl, 4);
		pl.writeUInt16LE(this.udp.address().port, 8);
		this.udpOut(build(PK.UDPHELLO, this.me, 0, 0, 0, pl), this.srv.port, this.srv.addr, false);
	}
	p2pTick (now) {
		if (!this.p2p || !this.udp || !this.token || !this.srv) return;
		const due = this.udpOk ? now - this.lastUdpHello > 10000 : (now - this.lastUdpHello > 500 && this.udpHelloTries < 20);
		if (due) { this.sendUdpHello(); this.lastUdpHello = now; this.udpHelloTries++; }
		for (const [n, p] of this.peers) {
			if (n === this.me) continue;
			if (p.direct && now - p.dseen > 5000) this.directDown(n);
			for (const pe of p.pend.values()) {
				if (now < pe.next) continue;
				if (++pe.tries > 10 || !this.isDirect(n)) { this.directDown(n); break; }
				this.udpOut(pe.buf, p.daddr.port, p.daddr.addr, true);
				pe.next = now + 200;
			}
			if (p.direct || !p.cand.length) continue;
			if (now >= p.punchUntil) {
				if (!p.nextRetry) p.nextRetry = now + 30000;
				else if (now >= p.nextRetry) { p.punchUntil = now + 4000; p.nextRetry = 0; }
				continue;
			}
			if (now < p.nextPunch) continue;
			const pl = Buffer.alloc(6); pl.writeUInt32LE(this.roomKey, 0); pl[4] = this.me; pl[5] = n;
			const b = build(PK.PUNCH, this.me, n, 0, 0, pl);
			const targets = [...p.cand];
			if (p.daddr && !targets.some(c => c.addr === p.daddr.addr && c.port === p.daddr.port)) targets.push(p.daddr);
			for (const c of targets) this.udpOut(b, c.port, c.addr, true);
			p.nextPunch = now + 200;
		}
	}

	// ---------------------------------------------------------------- receiving
	onUdp (msg, rinfo) {
		if (msg.length >= 8 && msg.toString('latin1', 0, 4) === 'PBKQ') {
			if (this.host && this.mode === 'wifi' && msg.readUInt32LE(4) === this.hash) {
				const name = Buffer.from(this.room, 'utf8').subarray(0, 63);
				const r = Buffer.alloc(9 + name.length);
				r.write('PBKR', 0, 'latin1'); r.writeUInt32LE(this.hash, 4); r[8] = this.peers.size; name.copy(r, 9);
				this.udp.send(r, rinfo.port, rinfo.address);
			}
			return;
		}
		if (msg.length >= 9 && msg.toString('latin1', 0, 4) === 'PBKR') {
			if (msg.readUInt32LE(4) !== this.hash) return;
			const name = msg.subarray(9).toString('utf8');
			if (!this.rooms.some(r => r.name === name)) this.rooms.push({ name, addr: rinfo.address, port: rinfo.port });
			return;
		}
		if (msg.length < 10 || msg[0] !== 0x50 || msg[1] !== 0x42) return;
		let src = 0;
		for (const [n, p] of this.peers) if (p.addr === rinfo.address && p.port === rinfo.port) { src = n; break; }
		if (!src && this.host && msg[2] === PK.HELLO) {
			for (let i = 2; i <= MAXP; i++) if (!this.peers.has(i)) { src = i; break; }
			if (!src) { this.udp.send(build(PK.ERROR, 1, 0, 0, 0, Buffer.from('full')), rinfo.port, rinfo.address); return; }
			this.pendingHello = { num: src, addr: rinfo.address, port: rinfo.port };
		}
		this.handle(src, msg);
	}
	onTcpData (chunk) {
		this.tcpBuf = this.tcpBuf ? Buffer.concat([this.tcpBuf, chunk]) : chunk;
		while (this.tcpBuf.length >= 4) {
			const len = this.tcpBuf.readUInt32LE(0) & 0xFFFFFF;
			if (this.tcpBuf.length < 4 + len) break;
			const f = this.tcpBuf.subarray(4, 4 + len);
			this.tcpBuf = this.tcpBuf.subarray(4 + len);
			this.handle(0, f);
		}
	}
	handle (src, b) {
		if (this.mode === 'online' && src) b[3] = src;   // a direct packet: we know who sent it
		const type = b[2], from = b[3], to = b[4], flags = b[5], seq = b.readUInt16LE(6);
		const d = this.mode === 'online' ? b.subarray(10) : b.subarray(10, 10 + b.readUInt16LE(8));
		const peer = src ? this.peers.get(src) : null;
		if (peer) peer.lastSeen = Date.now();
		if ((flags & 1) && this.mode === 'wifi' && src) {
			if (this.pendingHello && this.pendingHello.num === src && !this.peers.has(src)) {
				// temporary record so the ACK can be sent
				this.peers.set(src, this.newPeer('Player', this.pendingHello.addr, this.pendingHello.port));
				this.peers.get(src).fresh = true;
			}
			const p = this.peers.get(src);
			if (p) {
				const ack = Buffer.alloc(2); ack.writeUInt16LE(seq, 0);
				this.sendPk(src, PK.ACK, this.me, src, ack, false);
				if (p.seen.includes(seq)) return;
				p.seen.push(seq); if (p.seen.length > 64) p.seen.shift();
			}
		}
		switch (type) {
		case PK.ACK:
			if (peer && d.length >= 2) peer.pend.delete(d.readUInt16LE(0));
			break;
		case PK.WELCOME: {
			if (d.length < 2) break;
			this.me = d[0];
			const cnt = d[1];
			let o = 2;
			const hostPeer = this.peers.get(1);
			for (let k = 0; k < cnt && o + 2 <= d.length; k++) {
				const num = d[o++], nl = d[o++];
				const name = d.subarray(o, o + nl).toString('utf8'); o += nl;
				if (num === this.me) { this.myName = name; continue; }
				if (num === 1 && hostPeer) { hostPeer.name = name; continue; }
				this.peers.set(num, Object.assign(this.newPeer(name), this.mode === 'wifi' ? {} : {}));
			}
			for (const v of this.mine.values()) v.dirty = true;
			this.connected = true;
			this.pushState();
			break;
		}
		case PK.JOIN: {
			if (d.length < 1 || d[0] === this.me) break;
			const num = d[0], name = d.subarray(1).toString('utf8');
			const fresh = !this.peers.has(num);
			if (fresh) this.peers.set(num, this.newPeer(name)); else this.peers.get(num).name = name;
			if (fresh) { this.event('join', num, name); this.pushState(); }
			break;
		}
		case PK.LEAVE:
			if (d.length >= 1) this.peerGone(d[0]);
			break;
		case PK.ERROR:
			if (!this.connected) this.joinError = d.toString('utf8') || 'error';
			break;
		case PK.BYE:
			if (this.host) this.peerGone(src);
			else if (this.mode === 'online' ? src === 0 : src === 1) this.dropAll();
			break;
		case PK.PING:
			if (d.length >= 4) {
				const ts = d.subarray(0, 4);
				if (this.mode === 'online') {
					if (!from || from === this.me) break;
					const p = this.peers.get(from);
					if (src && p && p.daddr) this.udpOut(build(PK.PONG, this.me, from, 0, 0, ts), p.daddr.port, p.daddr.addr, true);
					else this.relayTo([from], PK.PONG, from, ts, 0, true);
				} else if (src) this.sendPk(src, PK.PONG, this.me, src, ts, false);
			}
			break;
		case PK.PONG: {
			const who = this.mode === 'online' ? from : src;
			const p = this.peers.get(who);
			if (d.length < 4 || !p) break;
			const ms = (((Date.now() % 4294967296) >>> 0) - d.readUInt32LE(0)) >>> 0;
			if (ms > 30000) break;
			p.rtt = p.rtt ? p.rtt * 0.7 + ms * 0.3 : Math.max(1, ms);
			break;
		}
		case PK.P2PINFO:
			if (this.mode !== 'online' || src || d.length < 8 || !this.p2p) break;
			this.token = d.readUInt32LE(0); this.roomKey = d.readUInt32LE(4);
			this.udpOk = false; this.udpHelloTries = 0; this.lastUdpHello = 0;
			if (!this.udp) this.openUdp(0).catch(() => {});
			break;
		case PK.PEERADDR: {
			if (this.mode !== 'online' || src || d.length < 13 || !this.p2p) break;
			const p = this.peers.get(d[0]);
			if (!p || d[0] === this.me) break;
			p.cand = [{ addr: ipString(d.subarray(1, 5)), port: d.readUInt16LE(5) }];
			const lip = ipString(d.subarray(7, 11)), lport = d.readUInt16LE(11);
			if (lip !== '0.0.0.0' && lport && !(lip === p.cand[0].addr && lport === p.cand[0].port)) p.cand.push({ addr: lip, port: lport });
			p.punchUntil = Date.now() + 6000; p.nextPunch = 0; p.nextRetry = 0;
			break;
		}
		case PK.HELLO:
			if (this.host && this.mode === 'wifi' && src) {
				const p = this.peers.get(src);
				const name = d.toString('utf8').slice(0, 31) || 'Player';
				if (p && p.fresh) { p.fresh = false; p.name = name; this.hostAddPeer(src); }
			}
			break;
		case PK.MSG: case PK.SHARED: {
			const realFrom = this.mode === 'online' ? from : (this.host ? src : from);
			if (this.mode === 'online' && seq && this.peers.has(realFrom)) {
				const p = this.peers.get(realFrom);
				if (type === PK.MSG) {
					if (p.msgSeen.includes(seq)) break;   // the same message came both ways
					p.msgSeen.push(seq); if (p.msgSeen.length > 32) p.msgSeen.shift();
				} else {
					const age = ((seq - p.shSeq) << 16) >> 16;
					if (p.haveShSeq && age <= 0 && age > -1000) break;   // older than what we have
					p.shSeq = seq; p.haveShSeq = true;
				}
			}
			if (type === PK.MSG && (to === 0 || to === this.me)) this.event('msg', realFrom, d.toString('utf8'));
			if (type === PK.SHARED) this.applyShared(realFrom, d);
			if (this.host) {
				for (const n of this.peers.keys()) {
					if (n === realFrom || n === this.me) continue;
					if (type === PK.MSG && to !== 0 && to !== n) continue;
					this.sendPk(n, type, realFrom, to, d, type === PK.MSG);
				}
			}
			break;
		}
		case PK.ROOMS:
			this.rooms = d.toString('utf8').split('\n').filter(Boolean).map(name => ({ name }));
			this.roomsArrived = true;
			break;
		}
	}
	applyShared (from, d) {
		let o = 0;
		while (o + 3 <= d.length) {
			const nl = d[o++];
			if (o + nl + 2 > d.length) break;
			const name = d.subarray(o, o + nl).toString('utf8'); o += nl;
			const vl = d.readUInt16LE(o); o += 2;
			if (o + vl > d.length) break;
			this.emit('shared', { from, name, value: d.subarray(o, o + vl).toString('utf8') });
			o += vl;
		}
	}
	welcomePayload (you) {
		const parts = [Buffer.from([you, this.peers.size + 1])];
		const all = [[1, this.myName], ...[...this.peers].map(([n, p]) => [n, p.name])];
		for (const [n, name] of all) { const nm = Buffer.from(name, 'utf8').subarray(0, 31); parts.push(Buffer.from([n, nm.length]), nm); }
		return Buffer.concat(parts);
	}
	hostAddPeer (num) {
		const p = this.peers.get(num);
		this.sendPk(num, PK.WELCOME, 1, num, this.welcomePayload(num), true);
		const j = Buffer.concat([Buffer.from([num]), Buffer.from(p.name, 'utf8').subarray(0, 31)]);
		for (const n of this.peers.keys()) if (n !== num) this.sendPk(n, PK.JOIN, 1, n, j, true);
		this.event('join', num, p.name);
		this.pushState();
	}
	peerGone (num) {
		const p = this.peers.get(num);
		if (!p || num === this.me) return;
		this.peers.delete(num);
		this.event('leave', num, p.name);
		if (this.host) for (const n of this.peers.keys()) this.sendPk(n, PK.LEAVE, 1, n, Buffer.from([num]), true);
		this.pushState();
	}
	dropAll () {
		const was = this.connected;
		for (const n of [...this.peers.keys()]) if (n !== this.me) { const p = this.peers.get(n); this.peers.delete(n); this.event('leave', n, p.name); }
		this.connected = false;
		this.host = false;
		if (this.tcp) { this.tcp.destroy(); this.tcp = null; }
		if (was) this.pushState();
	}

	// ---------------------------------------------------------------- timing
	tick () {
		if (!this.connected && !this.host) return;
		const now = Date.now();
		if (this.mode === 'wifi') {
			for (const [n, p] of this.peers) {
				for (const [seq, pe] of p.pend) {
					if (now < pe.next) continue;
					if (++pe.tries > 12) { p.pend.delete(seq); continue; }
					if (p.addr) this.udp.send(pe.buf, p.port, p.addr);
					pe.next = now + 250;
				}
				if (now - p.lastSeen > 6000) {
					if (this.host) this.peerGone(n);
					else if (n === 1) { this.dropAll(); return; }
				}
			}
		} else if (this.mode === 'online') {
			if (now - this.lastRelayPing > 5000) { this.sendPk(0, PK.PING, this.me, 0, null, false); this.lastRelayPing = now; }
			this.p2pTick(now);
		}
		// pings carry a time stamp; the answer gives the "ping to player" block
		for (const [n, p] of this.peers) {
			if (n === this.me || now - p.lastPing <= 1000) continue;
			const ts = Buffer.alloc(4); ts.writeUInt32LE((now % 4294967296) >>> 0, 0);
			if (this.mode === 'online') {
				if (this.isDirect(n)) this.udpOut(build(PK.PING, this.me, n, 0, 0, ts), p.daddr.port, p.daddr.addr, true);
				else this.relayTo([n], PK.PING, n, ts, 0, true);
				p.lastPing = now;
			} else if (this.host || n === 1) { this.sendPk(n, PK.PING, this.me, n, ts, false); p.lastPing = now; }
		}
		const key = JSON.stringify(this.state().links);
		if (key !== this.linkKey) { this.linkKey = key; this.pushState(); }
		if (now - this.lastShared >= 50) {
			const full = now - this.lastFull > 1000;
			this.sendShared(full);
			if (full) this.lastFull = now;
			this.lastShared = now;
		}
	}
	sendShared (full) {
		const parts = [];
		let size = 0;
		for (const [name, v] of this.mine) {
			if (!full && !v.dirty) continue;
			const nm = Buffer.from(name, 'utf8').subarray(0, 255), val = Buffer.from(v.value, 'utf8').subarray(0, 1000);
			if (size + 3 + nm.length + val.length > 1400) break;
			const len = Buffer.alloc(2); len.writeUInt16LE(val.length, 0);
			parts.push(Buffer.from([nm.length]), nm, len, val);
			size += 3 + nm.length + val.length;
			v.dirty = false;
		}
		if (!parts.length) return;
		const payload = Buffer.concat(parts);
		if (this.mode === 'online') {
			this.shSeq = (this.shSeq + 1) & 0xFFFF || 1;
			const b = build(PK.SHARED, this.me, 0, 0, this.shSeq, payload);
			const relay = [];
			for (const [n, p] of this.peers) {
				if (n === this.me) continue;
				if (this.isDirect(n)) this.udpOut(b, p.daddr.port, p.daddr.addr, true); else relay.push(n);
			}
			this.relayTo(relay, PK.SHARED, 0, payload, this.shSeq, true);
			return;
		}
		if (!this.host) this.sendPk(1, PK.SHARED, this.me, 0, payload, false);
		else for (const n of this.peers.keys()) this.sendPk(n, PK.SHARED, this.me, 0, payload, false);
	}

	// ---------------------------------------------------------------- what the blocks call
	parseServer (server) {
		const s = String(server || '').trim();
		if (!s) return null;
		const m = /^\[?([^\]]+?)\]?(?::(\d+))?$/.exec(s.replace(/^\w+:\/\//, '').replace(/\/.*$/, ''));
		return m ? { host: m[1], port: m[2] ? +m[2] : ONLINE_PORT } : null;
	}
	connectTcp (server) {
		return new Promise((resolve, reject) => {
			const t = this.parseServer(server);
			if (!t) return reject(new Error('No online server is set. Add one in 3DS ▸ 3DS game settings.'));
			const s = net.connect(t.port, t.host);
			const timer = setTimeout(() => { s.destroy(); reject(new Error('Could not reach the online server.')); }, 8000);
			s.setNoDelay(true);
			s.once('connect', () => { clearTimeout(timer); resolve(s); });
			s.once('error', e => { clearTimeout(timer); reject(e); });
		});
	}
	attachTcp (s) {
		this.tcp = s; this.tcpBuf = null;
		this.srv = { addr: String(s.remoteAddress || '').replace(/^::ffff:/, ''), port: s.remotePort };   // the relay's UDP side
		s.on('data', c => this.onTcpData(c));
		s.on('close', () => { if (this.tcp === s) { this.tcp = null; this.dropAll(); } });
		s.on('error', () => {});
	}
	joinPayload (name) {
		const h = Buffer.alloc(4); h.writeUInt32LE(this.hash, 0);
		const nm = Buffer.from(name, 'utf8').subarray(0, 31);
		return Buffer.concat([h, Buffer.from([nm.length]), nm, Buffer.from(this.room, 'utf8').subarray(0, 63)]);
	}
	async leave () {
		if (this.connected || this.host) {
			if (this.mode === 'online') this.sendPk(0, PK.BYE, this.me, 0, null, false);
			else for (const n of this.peers.keys()) this.sendPk(n, PK.BYE, this.me, n, null, false);
		}
		this.dropAll();
		this.closeUdp();
		const mine = this.mine, p2p = this.p2p;
		this.reset();
		this.p2p = p2p;
		this.mine = mine;
		this.pushState();
	}
	async hostRoom (title, room, mode, name, server, opts = {}) {
		await this.leave();
		this.p2p = opts.p2p !== false;
		this.hash = fnv1a(title); this.room = String(room).slice(0, 63); this.myName = name;
		if (mode === 'online') {
			const s = await this.connectTcp(server);
			this.mode = 'online'; this.attachTcp(s);
			this.sendPk(0, PK.CREATE, 0, 0, this.joinPayload(name), false);
			return this.waitConnected(12000);
		}
		this.mode = 'wifi';
		await this.openUdp(LAN_PORT);
		this.host = true; this.me = 1; this.connected = true;
		this.pushState();
		return true;
	}
	async findRooms (title, mode, server) {
		this.hash = fnv1a(title);
		this.rooms = [];
		if (mode === 'online') {
			const keep = this.tcp && this.mode === 'online';
			const s = keep ? this.tcp : await this.connectTcp(server);
			if (!keep) { this.mode = 'online'; this.attachTcp(s); }
			this.roomsArrived = false;
			const h = Buffer.alloc(4); h.writeUInt32LE(this.hash, 0);
			this.sendPk(0, PK.LIST, 0, 0, h, false);
			const t0 = Date.now();
			while (!this.roomsArrived && Date.now() - t0 < 8000 && this.tcp) await new Promise(r => setTimeout(r, 50));
			if (!keep && !this.connected) { s.destroy(); this.tcp = null; this.mode = null; }
			return this.rooms.map(r => r.name);
		}
		const own = !this.udp;
		if (own) await this.openUdp(0);
		this.lanQuery();
		await new Promise(r => setTimeout(r, 500));
		this.lanQuery();
		await new Promise(r => setTimeout(r, 700));
		if (own && !this.connected && !this.host) this.closeUdp();
		return this.rooms.map(r => r.name);
	}
	async joinRoom (title, room, mode, name, server, opts = {}) {
		await this.leave();
		this.p2p = opts.p2p !== false;
		this.hash = fnv1a(title); this.room = String(room).slice(0, 63); this.myName = name;
		this.joinError = null;
		if (mode === 'online') {
			const s = await this.connectTcp(server);
			this.mode = 'online'; this.attachTcp(s);
			this.sendPk(0, PK.JOINROOM, 0, 0, this.joinPayload(name), false);
			return this.waitConnected(12000);
		}
		await this.openUdp(0);
		const t0 = Date.now();
		let found = null;
		while (!found && Date.now() - t0 < 3000) {
			this.lanQuery();
			await new Promise(r => setTimeout(r, 600));
			found = this.rooms.find(r => r.name.toLowerCase() === this.room.toLowerCase());
		}
		if (!found) { this.closeUdp(); return false; }
		this.mode = 'wifi';
		this.peers.set(1, this.newPeer('Host', found.addr, found.port));
		this.sendPk(1, PK.HELLO, 0, 1, Buffer.from(name, 'utf8').subarray(0, 31), true);
		return this.waitConnected(6000);
	}
	async waitConnected (ms) {
		const t0 = Date.now();
		while (!this.connected && Date.now() - t0 < ms && !this.joinError) {
			if (this.mode === 'online' && !this.tcp) break;
			await new Promise(r => setTimeout(r, 50));
		}
		if (!this.connected) await this.leave();
		return this.connected;
	}
	send (msg, to) {
		if (!this.connected) return;
		const d = Buffer.from(String(msg), 'utf8').subarray(0, this.mode === 'online' ? 60000 : 1300);
		if (this.mode === 'online') {
			this.msgId = (this.msgId + 1) & 0xFFFF || 1;
			const relay = [];
			for (const n of this.peers.keys()) {
				if (n === this.me || (to !== 0 && to !== n)) continue;
				if (this.isDirect(n) && d.length <= 1400) this.directReliable(n, PK.MSG, to, d, this.msgId); else relay.push(n);
			}
			this.relayTo(relay, PK.MSG, to, d, this.msgId, false);
			return;
		}
		if (this.host) { for (const n of this.peers.keys()) if (to === 0 || to === n) this.sendPk(n, PK.MSG, 1, to, d, true); return; }
		this.sendPk(1, PK.MSG, this.me, to, d, true);
	}
	setShared (name, value) {
		const v = this.mine.get(name);
		if (v && v.value === value) return;
		this.mine.set(name, { value: String(value), dirty: true });
	}
	close () { clearInterval(this.timer); this.leave(); }
}

module.exports = { PcNet, fnv1a, LAN_PORT, ONLINE_PORT };
