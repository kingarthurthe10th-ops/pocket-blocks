// Pocket Blocks desktop app: the editor window plus everything the browser can't do
// (building 3DS games, the emulator, sending to a 3DS, networking, the online relay).
'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, nativeImage, net: enet } = require('electron');
app.setName('Pocket Blocks');
if (process.platform === 'win32') app.setAppUserModelId('PocketBlocks.Editor');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const netmod = require('net');
const { spawn } = require('child_process');

const { buildGame, makeMenuArt } = require('./compiler/package');
const { PcNet } = require('./net/pcnet');
const QRCode = require('qrcode');
const { startRelay, DEFAULT_PORT: RELAY_PORT } = require('./relay/server');

const EDITOR_DIR = fs.existsSync(path.join(__dirname, 'editor', 'editor.html'))
	? path.join(__dirname, 'editor')
	: path.join(__dirname, '..', 'gui', 'build');

// ---------------------------------------------------------------- preferences
const prefsFile = () => path.join(app.getPath('userData'), 'prefs.json');
let prefs = {};
function loadPrefs () { try { prefs = JSON.parse(fs.readFileSync(prefsFile(), 'utf8')); } catch (e) { prefs = {}; } }
function savePrefs () { try { fs.mkdirSync(path.dirname(prefsFile()), { recursive: true }); fs.writeFileSync(prefsFile(), JSON.stringify(prefs, null, 1)); } catch (e) { /* ignore */ } }

let win = null;
const log = s => { if (win && !win.isDestroyed()) win.webContents.send('pb-log', String(s)); };

// ---------------------------------------------------------------- building
async function buildFromJob (job, formats, outDir) {
	const JSZip = require('jszip');
	const zip = await JSZip.loadAsync(Buffer.from(job.sb3));
	const project = JSON.parse(await zip.file('project.json').async('string'));
	const getAsset = async name => {
		const f = zip.file(name);
		if (!f) throw new Error('missing asset ' + name);
		return f.async('nodebuffer');
	};
	let thumb = null;
	if (job.thumbnail && job.thumbnail.startsWith('data:image/png;base64,')) thumb = Buffer.from(job.thumbnail.split(',')[1], 'base64');
	return buildGame(project, getAsset, { outDir, formats, thumbnail: thumb, settings: job.settings, log });
}

// ---------------------------------------------------------------- emulator
function findEmulator () {
	const c = [
		prefs.emulatorPath,
		path.join(os.homedir(), 'Tools', 'azahar', 'azahar-windows-msvc-2126.2', 'azahar.exe'),
		path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Azahar', 'azahar.exe'),
		'C:\\Program Files\\Azahar\\azahar.exe',
		path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Lime3DS', 'lime3ds.exe'),
		path.join(process.env.LOCALAPPDATA || '', 'Citra', 'nightly', 'citra-qt.exe'),
	];
	const toolsDir = path.join(os.homedir(), 'Tools', 'azahar');
	try {
		for (const d of fs.readdirSync(toolsDir)) c.push(path.join(toolsDir, d, 'azahar.exe'));
	} catch (e) { /* none */ }
	return c.find(p => p && fs.existsSync(p)) || null;
}

// ---------------------------------------------------------------- sending to a 3DS (FBI Remote Install)
function localIpFor (target, sameNetworkOnly) {
	const t = target.split('.').map(Number);
	let best = null;
	for (const list of Object.values(os.networkInterfaces())) {
		for (const a of list || []) {
			if (a.family !== 'IPv4' || a.internal) continue;
			const ip = a.address.split('.').map(Number), m = a.netmask.split('.').map(Number);
			if (ip.every((v, i) => (v & m[i]) === (t[i] & m[i]))) return a.address;
			if (!best) best = a.address;
		}
	}
	return sameNetworkOnly ? null : best;
}
// Sends one file over HTTP, with Range support (FBI and other 3DS downloaders may ask for parts).
function serveFile (req, res, data, name, onProgress) {
	let start = 0, end = data.length - 1, status = 200;
	const headers = { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes',
		'Content-Disposition': `attachment; filename="${String(name).replace(/[^\w. -]+/g, '_')}"` };
	const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim());
	if (m && (m[1] || m[2])) {
		if (m[1]) { start = +m[1]; if (m[2]) end = Math.min(+m[2], data.length - 1); }
		else { start = Math.max(0, data.length - +m[2]); }
		if (start > end || start >= data.length) {
			res.writeHead(416, { 'Content-Range': `bytes */${data.length}` }); res.end(); return;
		}
		status = 206;
		headers['Content-Range'] = `bytes ${start}-${end}/${data.length}`;
	}
	headers['Content-Length'] = end - start + 1;
	res.writeHead(status, headers);
	if (req.method === 'HEAD') { res.end(); return; }
	const report = (ev, sent) => onProgress && onProgress(ev, { sent, total: data.length });
	report('start', start);
	let pos = start;
	const CHUNK = 64 * 1024;
	const pump = () => {
		while (pos <= end) {
			const stop = Math.min(pos + CHUNK, end + 1);
			const ok = res.write(data.subarray(pos, stop));
			pos = stop;
			report('progress', pos);
			if (!ok) { res.once('drain', pump); return; }
		}
		res.end();
		report(end === data.length - 1 ? 'done' : 'part', pos);
	};
	res.on('close', () => { if (pos <= end) report('stopped', pos); });
	pump();
}

// the 3DS address out of whatever was typed: "IP: 192.168.1.42", "192.168.1.42:5000"...
const parseIp = text => { const m = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})/.exec(String(text || '')); return m && m.slice(1).every(n => +n < 256) ? m.slice(1).join('.') : null; };

function fbiListening (ip, timeout = 600) {
	return new Promise(resolve => {
		const sock = netmod.connect(5000, ip);
		const done = ok => { sock.destroy(); resolve(ok); };
		sock.setTimeout(timeout, () => done(false));
		sock.on('connect', () => done(true));
		sock.on('error', () => done(false));
	});
}
// looks for FBI's Remote Install (port 5000) on this PC's home network (/24)
async function findFbi () {
	const me = (await routeAddress()) || ((await qrAddresses())[0] || {}).address;
	if (!me) return null;
	const base = me.split('.').slice(0, 3).join('.');
	const hosts = [];
	for (let i = 1; i < 255; i++) if (`${base}.${i}` !== me) hosts.push(`${base}.${i}`);
	let found = null;
	for (let i = 0; i < hosts.length && !found; i += 64) {
		const batch = hosts.slice(i, i + 64);
		const res = await Promise.all(batch.map(h => fbiListening(h)));
		const k = res.indexOf(true);
		if (k >= 0) found = batch[k];
	}
	return found;
}

async function sendToConsole (file, typed) {
	let ip = parseIp(typed);
	if (ip && !(await fbiListening(ip, 2500))) {
		log(`No answer from ${ip}. Looking for the 3DS on the network…`);
		ip = null;
	} else if (!ip) log('Looking for your 3DS on the network…');
	if (!ip) {
		const until = Date.now() + 60000;
		while (!ip && Date.now() < until) ip = await findFbi();
		if (!ip) throw new Error('Could not find a 3DS waiting in FBI. On the 3DS, open FBI ▸ Remote Install ▸ Receive URLs over the network, ' +
			'and make sure the 3DS is on the same Wi-Fi as this PC. Or use the QR code from 3DS ▸ Build .cia only.');
		log(`Found the 3DS at ${ip}.`);
		prefs.consoleIp = ip; savePrefs();
	}
	const data = fs.readFileSync(file);
	const name = path.basename(file).replace(/[^\w.-]+/g, '_');
	return new Promise((resolve, reject) => {
		let started = false;
		const server = http.createServer((req, res) => {
			if (decodeURIComponent((req.url || '').slice(1)) !== name) { res.writeHead(404); res.end(); return; }
			serveFile(req, res, data, name, (ev, p) => {
				if (ev === 'start') { started = true; log('The 3DS is downloading the game…'); }
				else if (ev === 'done') log('Downloaded. FBI is installing it…');
			});
		});
		server.on('error', reject);
		server.listen(0, '0.0.0.0', async () => {
			const port = server.address().port;
			const host = localIpFor(ip, true) || ((await qrAddresses())[0] || {}).address || localIpFor(ip);
			const url = `http://${host}:${port}/${name}`;
			log(`Asking the 3DS at ${ip} to install it…`);
			const sock = netmod.connect(5000, ip);
			const fail = msg => { clearTimeout(timer); clearTimeout(slow); try { sock.destroy(); } catch (e) { /* closed */ } server.close(); reject(new Error(msg)); };
			const timer = setTimeout(() => fail('The 3DS did not finish in time.'), 10 * 60 * 1000);
			const slow = setTimeout(() => { if (!started) log(`The 3DS hasn't started downloading yet. Press A on the 3DS to accept it. If you did, Windows Firewall may be blocking Pocket Blocks: allow it in Windows Security ▸ Firewall ▸ Allow an app.`); }, 30000);
			sock.setTimeout(8000, () => { if (!sock.pbConnected) fail(`Could not reach the 3DS at ${ip}. Is FBI waiting in Remote Install ▸ Receive URLs over the network?`); });
			sock.on('connect', () => {
				sock.pbConnected = true;
				sock.setTimeout(0);
				const p = Buffer.from(url, 'utf8');
				const h = Buffer.alloc(4); h.writeUInt32BE(p.length, 0);
				sock.write(Buffer.concat([h, p]));
				log('Confirm the install on the 3DS (press A).');
			});
			sock.on('data', () => { clearTimeout(timer); clearTimeout(slow); sock.destroy(); server.close(); resolve(); });
			sock.on('error', e => fail(`Could not reach the 3DS at ${ip}: ${e.message}`));
			sock.on('close', () => { if (sock.pbConnected && !started) fail('FBI closed the connection before downloading. Try again, and press A on the 3DS when it asks.'); });
		});
	});
}

// ---------------------------------------------------------------- installing with a QR code (FBI ▸ Remote Install ▸ Scan QR Code)
// A small web server on this PC hands out built .cia files; the QR code holds the address. Only files
// registered here are served, under a random name, and only to machines on the home network.
const QR_PORT = 47830;
const qrFiles = new Map();          // random id -> {file, name}
let qrServer = null;
const isPrivateIp = ip => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|127\.)/.test(String(ip).replace(/^::ffff:/, ''));
// The address this PC uses for its internet connection: that adapter is the one on the home Wi-Fi/router.
// (Connecting a UDP socket only picks a route; nothing is sent.)
function routeAddress () {
	return new Promise(resolve => {
		let done = false;
		const sock = require('dgram').createSocket('udp4');
		const finish = a => { if (done) return; done = true; try { sock.close(); } catch (e) { /* closed */ } resolve(a); };
		sock.on('error', () => finish(null));
		try { sock.connect(53, '8.8.8.8', () => finish(sock.address().address)); } catch (e) { finish(null); }
		setTimeout(() => finish(null), 1000);
	});
}
// home-network addresses of this PC, likeliest first (virtual machine and VPN adapters last)
async function qrAddresses () {
	const route = await routeAddress();
	const out = [];
	for (const [name, list] of Object.entries(os.networkInterfaces())) {
		for (const a of list || []) {
			if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.') || !isPrivateIp(a.address)) continue;
			const mac = String(a.mac || '').toLowerCase();
			const virtual = /vethernet|virtualbox|vmware|hyper-v|tailscale|zerotier|loopback|wsl|docker|vpn/i.test(name) ||
				/^(0a:00:27|08:00:27|00:15:5d|00:50:56|00:0c:29|00:05:69|00:1c:14)/.test(mac) || mac === '00:00:00:00:00:00';
			const home = /^192\.168\./.test(a.address) ? 0 : /^10\./.test(a.address) ? 1 : 2;
			out.push({ address: a.address, name, rank: (a.address === route ? -100 : 0) + (virtual ? 10 : 0) + home });
		}
	}
	return out.sort((a, b) => a.rank - b.rank).map(({ address, name }) => ({ address, name }));
}
function startQrServer () {
	if (qrServer) return Promise.resolve(qrServer.address().port);
	return new Promise((resolve, reject) => {
		const server = http.createServer((req, res) => {
			const m = /^\/([0-9a-f]{8})(?:\/[^/]*)?$/.exec(req.url || '');
			const entry = m && qrFiles.get(m[1]);
			if (!entry || !isPrivateIp(req.socket.remoteAddress)) { res.writeHead(404); res.end(); return; }
			let data;
			try { data = fs.readFileSync(entry.file); } catch (e) { res.writeHead(404); res.end(); return; }
			serveFile(req, res, data, entry.name, (ev, extra) => {
				if (ev === 'part') return;
				if (win && !win.isDestroyed()) win.webContents.send('pb-qr-progress', Object.assign({ id: m[1], ev }, extra));
			});
		});
		const listen = port => {
			server.once('error', e => { if (port && e.code === 'EADDRINUSE') listen(0); else reject(e); });
			server.listen(port, () => { qrServer = server; resolve(server.address().port); });
		};
		listen(QR_PORT);
	});
}
async function qrFor (file, address) {
	const port = await startQrServer();
	let id = null;
	for (const [k, v] of qrFiles) if (v.file === file) id = k;
	if (!id) { id = require('crypto').randomBytes(4).toString('hex'); qrFiles.set(id, { file, name: path.basename(file) }); }
	const addresses = await qrAddresses();
	const host = address || (addresses[0] && addresses[0].address) || '127.0.0.1';
	// FBI only needs the address; keep it short so the code stays easy to scan
	// short link and low error correction: fewer, bigger squares are easier for the 3DS camera to read
	const url = `http://${host}:${port}/${id}`;
	const dataUrl = await QRCode.toDataURL(url, { errorCorrectionLevel: 'L', margin: 3, scale: 10 });
	return { id, url, dataUrl, addresses, address: host };
}

// ---------------------------------------------------------------- network for games running in the editor
const pcnet = new PcNet();
pcnet.on('state', s => win && !win.isDestroyed() && win.webContents.send('pb-net-state', s));
pcnet.on('event', e => win && !win.isDestroyed() && win.webContents.send('pb-net-event', e));
pcnet.on('shared', e => win && !win.isDestroyed() && win.webContents.send('pb-net-shared', e));
const playerName = () => prefs.playerName || os.userInfo().username || 'Player';
const pcMode = m => (m === 'online' ? 'online' : 'wifi');

let relay = null;

function lanAddresses () {
	const out = [];
	for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
	return out;
}

function setupIpc () {
	ipcMain.handle('pb-choose-folder', async () => {
		if (SELFTEST >= 0 && process.env.PB_TEST_OUTDIR) return process.env.PB_TEST_OUTDIR;
		const r = await dialog.showOpenDialog(win, { title: 'Where should the 3DS game go?', properties: ['openDirectory', 'createDirectory'],
			defaultPath: prefs.outDir || path.join(os.homedir(), 'Desktop') });
		if (r.canceled || !r.filePaths[0]) return null;
		prefs.outDir = r.filePaths[0]; savePrefs();
		return r.filePaths[0];
	});
	ipcMain.handle('pb-build', async (e, job) => {
		try {
			const r = await buildFromJob(job, job.formats, job.outDir);
			log('Done.');
			return { outputs: r.outputs, warnings: r.warnings, stats: r.stats, classic: r.classic };
		} catch (err) { return { error: err.message }; }
	});
	ipcMain.handle('pb-play', async (e, job) => {
		try {
			let emu = findEmulator();
			if (!emu) {
				const r = await dialog.showOpenDialog(win, { title: 'Find your 3DS emulator (Azahar)', filters: [{ name: 'Programs', extensions: ['exe'] }], properties: ['openFile'] });
				if (r.canceled || !r.filePaths[0]) return { error: 'No 3DS emulator was chosen. Azahar is free: azahar-emu.org' };
				emu = r.filePaths[0];
				prefs.emulatorPath = emu; savePrefs();
			}
			const dir = path.join(app.getPath('temp'), 'pocketblocks-play');
			fs.mkdirSync(dir, { recursive: true });
			const r = await buildFromJob(job, ['3dsx'], dir);
			log('Opening the emulator…');
			spawn(emu, [r.outputs['3dsx']], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
			return { ok: true };
		} catch (err) { return { error: err.message }; }
	});
	ipcMain.handle('pb-send', async (e, job) => {
		try {
			const dir = path.join(app.getPath('temp'), 'pocketblocks-send');
			fs.mkdirSync(dir, { recursive: true });
			const r = await buildFromJob(job, ['cia'], dir);
			await sendToConsole(r.outputs.cia, job.ip);
			return { ok: true };
		} catch (err) { return { error: err.message }; }
	});
	ipcMain.handle('pb-reveal', (e, p) => { if (p) shell.showItemInFolder(p); });
	ipcMain.handle('pb-preview-art', async (e, job) => {
		try {
			const thumb = job.thumbnail && job.thumbnail.startsWith('data:image/png;base64,') ? Buffer.from(job.thumbnail.split(',')[1], 'base64') : null;
			const art = await makeMenuArt({ title: String(job.title || 'Pocket Blocks game').slice(0, 63), author: String(job.author || '').slice(0, 63),
				thumbnail: thumb, icon: job.icon || null, banner: job.banner || null });
			return { icon: 'data:image/png;base64,' + art.icon.toString('base64'), banner: 'data:image/png;base64,' + art.banner.toString('base64') };
		} catch (err) { return { error: err.message }; }
	});
	ipcMain.handle('pb-qr', async (e, file, address) => {
		try {
			if (!file || !/\.cia$/i.test(file) || !fs.existsSync(file)) return { error: 'There is no .cia file to install.' };
			return await qrFor(file, address);
		} catch (err) { return { error: err.message }; }
	});
	ipcMain.handle('pb-get-prefs', () => prefs);
	ipcMain.handle('pb-set-prefs', (e, p) => { Object.assign(prefs, p); savePrefs(); });
	ipcMain.handle('pb-relay-start', async () => {
		if (relay) return { port: relay.port, addresses: lanAddresses() };
		try {
			relay = await startRelay(prefs.relayPort || RELAY_PORT, s => console.log(s));
			return { port: relay.port, addresses: lanAddresses() };
		} catch (err) { relay = null; return { error: `The online server could not start: ${err.message}` }; }
	});
	ipcMain.handle('pb-relay-stop', async () => { if (relay) await relay.close(); relay = null; });

	ipcMain.handle('pb-fetch', async (e, url, body) => {
		try {
			const res = await enet.fetch(url, body === null || body === undefined ? {} : { method: 'POST', body, headers: { 'Content-Type': 'text/plain' } });
			return { status: res.status, text: await res.text() };
		} catch (err) { return { status: 0, text: '' }; }
	});
	ipcMain.handle('pb-net-host', async (e, title, room, mode, server, p2p) => { try { return await pcnet.hostRoom(title, room, pcMode(mode), playerName(), server, { p2p: p2p !== false }); } catch (err) { log(err.message); return false; } });
	ipcMain.handle('pb-net-find', async (e, title, mode, server) => { try { return await pcnet.findRooms(title, pcMode(mode), server); } catch (err) { return []; } });
	ipcMain.handle('pb-net-join', async (e, title, room, mode, server, p2p) => { try { return await pcnet.joinRoom(title, room, pcMode(mode), playerName(), server, { p2p: p2p !== false }); } catch (err) { return false; } });
	ipcMain.on('pb-net-leave', () => pcnet.leave());
	ipcMain.on('pb-net-send', (e, msg, to) => pcnet.send(msg, to));
	ipcMain.on('pb-net-shared', (e, name, value) => pcnet.setShared(name, value));
}

// ---------------------------------------------------------------- window
const SELFTEST = process.argv.indexOf('--selftest');

function createWindow () {
	win = new BrowserWindow({
		show: SELFTEST < 0,
		width: 1366, height: 860, minWidth: 1024, minHeight: 640,
		title: 'Pocket Blocks',
		icon: path.join(__dirname, 'icon.png'),
		backgroundColor: '#e8edf1',
		autoHideMenuBar: true,
		webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: false, spellcheck: false, backgroundThrottling: SELFTEST < 0 }
	});
	Menu.setApplicationMenu(null);
	win.webContents.setWindowOpenHandler(({ url }) => {
		if (/^https?:/.test(url)) shell.openExternal(url);
		return { action: 'deny' };
	});
	win.webContents.on('will-navigate', (e, url) => {
		if (!url.startsWith('file:')) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); }
	});
	win.webContents.session.on('will-download', (e, item) => {
		item.setSaveDialogOptions({ title: 'Save', defaultPath: path.join(prefs.saveDir || app.getPath('documents'), item.getFilename()) });
		item.once('done', (ev, state) => { if (state === 'completed') { prefs.saveDir = path.dirname(item.getSavePath()); savePrefs(); } });
	});
	win.webContents.session.setPermissionRequestHandler((wc, permission, cb) => cb(['media', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen'].includes(permission)));
	win.webContents.on('before-input-event', (e, input) => {
		if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools();
	});
	win.on('page-title-updated', (e, t) => { e.preventDefault(); win.setTitle(t.includes('Pocket Blocks') ? t : `${t} - Pocket Blocks`); });
	win.loadFile(path.join(EDITOR_DIR, 'editor.html'));
	win.on('closed', () => { win = null; });
	// The editor asks before closing with unsaved changes (beforeunload). Electron gives no dialog of its own
	// and just refuses to close, so ask here, like a browser does.
	win.webContents.on('will-prevent-unload', e => {
		if (SELFTEST >= 0) { e.preventDefault(); return; }
		const choice = dialog.showMessageBoxSync(win, {
			type: 'question',
			title: 'Pocket Blocks',
			message: 'Leave Pocket Blocks?',
			detail: 'Changes you made to this project may not be saved. Use File ▸ Save to your computer to keep them.',
			buttons: ['Leave', 'Stay'],
			defaultId: 0,
			cancelId: 1,
			noLink: true
		});
		if (choice === 0) e.preventDefault();
	});
	if (SELFTEST >= 0) {
		win.webContents.setAudioMuted(true);
		require('./selftest').run(win, process.argv[SELFTEST + 1] || 'selftest-out', process.argv[SELFTEST + 2])
			.catch(e => console.error(e)).then(() => app.quit());
	}
}

app.whenReady().then(() => {
	loadPrefs();
	setupIpc();
	createWindow();
});
app.on('window-all-closed', () => { pcnet.close(); if (relay) relay.close(); app.quit(); });
