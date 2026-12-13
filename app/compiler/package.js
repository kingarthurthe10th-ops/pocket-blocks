// Turns a compiled project into a .3dsx and/or .cia using the bundled player and tools.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { compileProject } = require('./compile');
const assets = require('./assets');

const TOOLS = process.env.PB_TOOLS || path.join(__dirname, '..', 'tools');
const tool = n => path.join(TOOLS, n);

function run (exe, args, cwd) {
	return new Promise((resolve, reject) => {
		execFile(exe, args, { cwd, windowsHide: true, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
			if (err) reject(new Error(`${path.basename(exe)} failed: ${(stderr || stdout || err.message).toString().trim().slice(-1500)}`));
			else resolve(stdout.toString());
		});
	});
}

function fnv1a (s) {
	let h = 0x811c9dc5;
	for (const b of Buffer.from(s, 'utf8')) { h ^= b; h = Math.imul(h, 0x01000193) >>> 0; }
	return h >>> 0;
}

function xmlEscape (s) { return String(s).replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c])); }
function safeName (s) { return String(s).replace(/[\\/:*?"<>|]+/g, '').trim().slice(0, 60) || 'game'; }

function hueOf (title) { return fnv1a(title) % 360; }

async function renderSvg (svg) {
	const { Resvg } = require('@resvg/resvg-js');
	const f = assets.fonts();
	const r = new Resvg(svg, { font: { fontFiles: f.files, loadSystemFonts: false, defaultFontFamily: f.map['Sans Serif'] } });
	return r.render().asPng();
}

function picture (pngBuf, x, y, w, h) {
	if (!pngBuf) return '';
	return `<image x="${x}" y="${y}" width="${w}" height="${h}" preserveAspectRatio="xMidYMid meet" href="data:image/png;base64,${pngBuf.toString('base64')}"/>`;
}

async function makeIcon (title, thumb) {
	const hue = hueOf(title);
	const letter = xmlEscape((title.trim()[0] || '?').toUpperCase());
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48">
<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="hsl(${hue},75%,62%)"/><stop offset="1" stop-color="hsl(${hue},70%,42%)"/></linearGradient></defs>
<rect x="1" y="1" width="46" height="46" rx="9" fill="url(#g)"/>
${thumb ? picture(thumb, 4, 4, 40, 40) : `<text x="24" y="34" font-size="28" text-anchor="middle" fill="#fff" font-family="Noto Sans" font-weight="bold">${letter}</text>`}
</svg>`;
	return renderSvg(svg);
}

async function makeBanner (title, author, thumb) {
	const hue = hueOf(title);
	let t = title.length > 22 ? title.slice(0, 21) + '…' : title;
	const size = t.length > 14 ? 17 : 22;
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="128">
<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="hsl(${hue},70%,66%)"/><stop offset="1" stop-color="hsl(${hue},65%,40%)"/></linearGradient></defs>
<rect x="24" y="20" width="208" height="88" rx="12" fill="url(#g)" stroke="#fff" stroke-width="3"/>
${thumb ? picture(thumb, 34, 30, 68, 68) : ''}
<text x="${thumb ? 168 : 128}" y="${thumb ? 66 : 70}" font-size="${size}" text-anchor="middle" fill="#fff" font-family="Noto Sans" font-weight="bold">${xmlEscape(t)}</text>
<text x="${thumb ? 168 : 128}" y="${thumb ? 88 : 92}" font-size="11" text-anchor="middle" fill="#ffffffcc" font-family="Noto Sans">${xmlEscape(author || 'Made with Pocket Blocks')}</text>
</svg>`;
	return renderSvg(svg);
}

// ---- custom icon and banner: costumes "icon" / "banner" of the hidden sprite "3DS Home Menu"
const ART_SPRITE = '3DS Home Menu';
const ART_SIZE = { icon: [48, 48], banner: [256, 128] };

// any costume picture (SVG, PNG or JPG), fitted whole into w x h, as a PNG
async function renderArt (art, w, h) {
	const fmt = String(art.format || '').toLowerCase();
	const data = Buffer.isBuffer(art.data) ? art.data : Buffer.from(art.data, typeof art.data === 'string' ? 'base64' : undefined);
	let href;
	if (fmt === 'svg') {
		const { Resvg } = require('@resvg/resvg-js');
		const f = assets.fonts();
		const font = { fontFiles: f.files, loadSystemFonts: false, defaultFontFamily: f.map['Sans Serif'] || 'Noto Sans' };
		const svg = assets.fixSvgFonts(data.toString('utf8'));
		const probe = new Resvg(svg, { font });
		const zoom = Math.min(w / Math.max(1, probe.width), h / Math.max(1, probe.height)) * 3;
		const png = new Resvg(svg, { font, fitTo: { mode: 'zoom', value: zoom } }).render().asPng();
		href = 'data:image/png;base64,' + png.toString('base64');
	} else if (fmt === 'png' || fmt === 'jpg' || fmt === 'jpeg') {
		href = `data:image/${fmt === 'png' ? 'png' : 'jpeg'};base64,${data.toString('base64')}`;
	} else throw new Error('The icon or banner picture is in a format that cannot be used: ' + fmt);
	return renderSvg(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">` +
		`<image x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="xMidYMid meet" href="${href}"/></svg>`);
}

// the PNGs for the HOME Menu: custom art when given, otherwise made from the title and stage picture
async function makeMenuArt ({ title, author, thumbnail, icon, banner }) {
	return {
		icon: icon ? await renderArt(icon, ...ART_SIZE.icon) : await makeIcon(title, thumbnail),
		banner: banner ? await renderArt(banner, ...ART_SIZE.banner) : await makeBanner(title, author, thumbnail),
	};
}

// a short two-note jingle for the HOME Menu banner
function bannerSound () {
	const rate = 22050, n = Math.floor(rate * 1.1);
	const b = Buffer.alloc(44 + n * 2);
	b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12);
	b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28);
	b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
	for (let i = 0; i < n; i++) {
		const t = i / rate;
		const f = t < 0.18 ? 784 : 1175;
		const tt = t < 0.18 ? t : t - 0.18;
		const env = Math.exp(-tt * 6) * Math.min(1, tt * 200);
		const v = Math.sin(2 * Math.PI * f * t) * 0.6 + Math.sin(4 * Math.PI * f * t) * 0.15;
		b.writeInt16LE(Math.round(v * env * 9000), 44 + i * 2);
	}
	return b;
}

/**
 * opts: { outDir, formats: ['3dsx','cia'], thumbnail: Buffer (png), log, settings }
 * returns { outputs: {3dsx?: path, cia?: path}, warnings, stats }
 */
async function buildGame (project, getAsset, opts = {}) {
	const log = opts.log || (() => {});
	const formats = opts.formats || ['3dsx', 'cia'];
	// the hidden "3DS Home Menu" sprite only holds the icon and banner; the game never sees it
	const artSprite = project.targets.find(t => !t.isStage && t.name === ART_SPRITE);
	if (artSprite) project = Object.assign({}, project, { targets: project.targets.filter(t => t !== artSprite) });
	const loadArt = async (settings, kind) => {
		if (!artSprite || settings[kind] !== 'custom') return null;
		const c = (artSprite.costumes || []).find(x => x.name === kind);
		if (!c) return null;
		return { data: await getAsset(c.md5ext || `${c.assetId}.${c.dataFormat}`), format: c.dataFormat };
	};
	log('Compiling blocks and converting costumes and sounds…');
	const result = await compileProject(project, getAsset, { settings: opts.settings, log });
	const settings = result.settings;
	const title = String(settings.title || 'Pocket Blocks game').slice(0, 63);
	const author = String(settings.author || '').slice(0, 63);
	const desc = String(settings.description || 'Made with Pocket Blocks').slice(0, 127);

	const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketblocks-'));
	try {
		const romfs = path.join(work, 'romfs');
		for (const [rel, data] of Object.entries(result.files)) {
			const p = path.join(romfs, rel);
			fs.mkdirSync(path.dirname(p), { recursive: true });
			fs.writeFileSync(p, data);
		}
		fs.copyFileSync(tool('cacert.pem'), path.join(romfs, 'cacert.pem'));

		log('Making the HOME Menu icon and banner…');
		const art = await makeMenuArt({ title, author, thumbnail: opts.thumbnail,
			icon: await loadArt(settings, 'icon'), banner: await loadArt(settings, 'banner') });
		fs.writeFileSync(path.join(work, 'icon.png'), art.icon);
		fs.writeFileSync(path.join(work, 'banner.png'), art.banner);
		fs.writeFileSync(path.join(work, 'banner.wav'), bannerSound());
		await run(tool('bannertool.exe'), ['makesmdh', '-s', title, '-l', desc, '-p', author || 'Pocket Blocks', '-i', 'icon.png', '-o', 'icon.smdh'], work);

		const outDir = path.resolve(opts.outDir || process.cwd());
		fs.mkdirSync(outDir, { recursive: true });
		const base = safeName(title);
		const outputs = {};
		const elf = tool('pbplayer.elf');
		if (formats.includes('3dsx')) {
			log('Packing the .3dsx…');
			const out = path.join(outDir, base + '.3dsx');
			await run(tool('3dsxtool.exe'), [elf, out, '--smdh=icon.smdh', '--romfs=romfs'], work);
			outputs['3dsx'] = out;
		}
		if (formats.includes('cia')) {
			log('Packing the .cia…');
			await run(tool('bannertool.exe'), ['makebanner', '-i', 'banner.png', '-a', 'banner.wav', '-o', 'banner.bnr'], work);
			const h = fnv1a(title + '\u0000' + (settings.id || ''));
			// the install's ID comes from the name; settings.uniqueId keeps an earlier one (so a renamed game replaces the old install)
			const keep = parseInt(String(settings.uniqueId || '').replace(/^0x/i, ''), 16);
			const unique = keep >= 0x300 && keep <= 0xF7FFF ? keep : 0xF0000 + (h % 0xFF00) + 0x80;
			const code = (h >>> 8).toString(36).toUpperCase().replace(/[^A-Z0-9]/g, '').padStart(4, '0').slice(-4);
			const rsf = fs.readFileSync(tool('template.rsf'), 'utf8')
				.replace('{{TITLE}}', title.replace(/[^A-Za-z0-9 ]/g, '').slice(0, 30) || 'PocketBlocks')
				.replace('{{PRODUCT}}', 'CTR-P-' + code)
				.replace('{{UNIQUEID}}', '0x' + unique.toString(16).toUpperCase());
			fs.writeFileSync(path.join(work, 'game.rsf'), rsf);
			const out = path.join(outDir, base + '.cia');
			await run(tool('makerom.exe'), ['-f', 'cia', '-o', out, '-target', 't', '-exefslogo', '-elf', elf, '-rsf', 'game.rsf', '-icon', 'icon.smdh', '-banner', 'banner.bnr'], work);
			outputs.cia = out;
			outputs.titleId = '000400000' + unique.toString(16).toUpperCase().padStart(5, '0') + '00';
		}
		return { outputs, warnings: result.warnings, stats: result.stats, classic: result.classic, romfsDir: opts.keepRomfs ? romfs : null };
	} finally {
		if (!opts.keepWork) fs.rmSync(work, { recursive: true, force: true });
	}
}

// Reads an .sb3 (zip) file and builds it.
async function buildSb3 (sb3Path, opts = {}) {
	const JSZip = require('jszip');
	const zip = await JSZip.loadAsync(fs.readFileSync(sb3Path));
	const project = JSON.parse(await zip.file('project.json').async('string'));
	const getAsset = async name => {
		const f = zip.file(name);
		if (!f) throw new Error('missing asset ' + name);
		return f.async('nodebuffer');
	};
	return buildGame(project, getAsset, opts);
}

module.exports = { buildGame, buildSb3, fnv1a, makeMenuArt, ART_SPRITE };

if (require.main === module) {
	const [, , input, outDir] = process.argv;
	if (!input) { console.log('usage: node package.js game.sb3 [outDir]'); process.exit(1); }
	buildSb3(input, { outDir: outDir || path.dirname(input), log: s => console.log(s) })
		.then(r => { console.log(JSON.stringify(r, null, 1)); })
		.catch(e => { console.error(e.stack || e.message); process.exit(1); });
}
