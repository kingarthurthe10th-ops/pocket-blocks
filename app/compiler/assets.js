// Costume rasterizing (SVG via resvg with Scratch's fonts, PNG, JPEG) and sound decoding (WAV incl. IMA ADPCM, MP3).
'use strict';
const fs = require('fs');
const path = require('path');
const { PNG } = require('pngjs');
const jpeg = require('jpeg-js');

let Resvg = null;
function resvg () { if (!Resvg) Resvg = require('@resvg/resvg-js').Resvg; return Resvg; }

// ---------------------------------------------------------------- fonts
const FONT_DIR = path.join(__dirname, 'fonts');
const SCRATCH_FONTS = {
	'Sans Serif': 'NotoSans-Medium.ttf', 'Serif': 'SourceSerifPro-Regular.ttf', 'Handwriting': 'handlee-regular.ttf',
	'Marker': 'Knewave.ttf', 'Curly': 'Griffy-Regular.ttf', 'Pixel': 'Grand9K-Pixel.ttf', 'Scratch': 'ScratchSavers_b2.ttf',
};
let fontFamilies = null;
function ttfFamily (buf) {
	try {
		const numTables = buf.readUInt16BE(4);
		for (let i = 0; i < numTables; i++) {
			const rec = 12 + i * 16;
			if (buf.toString('ascii', rec, rec + 4) !== 'name') continue;
			const off = buf.readUInt32BE(rec + 8);
			const count = buf.readUInt16BE(off + 2), strOff = off + buf.readUInt16BE(off + 4);
			let best = null;
			for (let k = 0; k < count; k++) {
				const r = off + 6 + k * 12;
				const plat = buf.readUInt16BE(r), nameId = buf.readUInt16BE(r + 6), len = buf.readUInt16BE(r + 8), so = buf.readUInt16BE(r + 10);
				if (nameId !== 1) continue;
				const raw = buf.subarray(strOff + so, strOff + so + len);
				if (plat === 3 || plat === 0) { let s = ''; for (let j = 0; j + 1 < raw.length; j += 2) s += String.fromCharCode(raw.readUInt16BE(j)); return s; }
				best = raw.toString('latin1');
			}
			return best;
		}
	} catch (e) { /* fall through */ }
	return null;
}
function fonts () {
	if (fontFamilies) return fontFamilies;
	fontFamilies = { files: [], map: {} };
	for (const [scratchName, file] of Object.entries(SCRATCH_FONTS)) {
		const p = path.join(FONT_DIR, file);
		if (!fs.existsSync(p)) continue;
		fontFamilies.files.push(p);
		fontFamilies.map[scratchName] = ttfFamily(fs.readFileSync(p)) || scratchName;
	}
	return fontFamilies;
}

function fixSvgFonts (svg) {
	const f = fonts();
	return svg.replace(/font-family\s*(=\s*"([^"]*)"|=\s*'([^']*)'|:\s*([^;"']*))/g, (all, _x, a, b, c) => {
		const name = (a || b || c || '').trim().replace(/^["']|["']$/g, '');
		const real = f.map[name];
		if (!real) return all;
		if (a !== undefined) return `font-family="${real}"`;
		if (b !== undefined) return `font-family='${real}'`;
		return `font-family: ${real}`;
	});
}

function isEmptySvg (svg) {
	const open = /<svg\b[^>]*>/i.exec(svg);
	if (!open) return false;
	const num = attr => { const m = new RegExp('\\s' + attr + '\\s*=\\s*["\']\\s*([-\\d.e]+)', 'i').exec(open[0]); return m ? parseFloat(m[1]) : null; };
	const vb = /viewBox\s*=\s*["']\s*[-\d.e]+[\s,]+[-\d.e]+[\s,]+([-\d.e]+)[\s,]+([-\d.e]+)/i.exec(open[0]);
	const w = num('width'), h = num('height');
	const zero = (w === 0 || h === 0) || (!!vb && (parseFloat(vb[1]) === 0 || parseFloat(vb[2]) === 0));
	// nothing drawn inside: only comments and white space
	const inner = svg.slice(open.index + open[0].length).replace(/<\/svg>\s*$/i, '').replace(/<!--[\s\S]*?-->/g, '').trim();
	return zero || inner === '';
}
function svgSize (svg) {
	const vb = /viewBox\s*=\s*["']\s*([-\d.e]+)[\s,]+([-\d.e]+)[\s,]+([-\d.e]+)[\s,]+([-\d.e]+)/i.exec(svg);
	const wm = /<svg[^>]*\swidth\s*=\s*["']([\d.e]+)(px)?["']/i.exec(svg);
	const hm = /<svg[^>]*\sheight\s*=\s*["']([\d.e]+)(px)?["']/i.exec(svg);
	let w = wm ? parseFloat(wm[1]) : 0, h = hm ? parseFloat(hm[1]) : 0;
	if (vb) { if (!w) w = parseFloat(vb[3]); if (!h) h = parseFloat(vb[4]); }
	return { w: w || 1, h: h || 1 };
}

// Picks how many texture pixels per logical unit: sharp small sprites, modest memory for big ones.
function chooseScale (lw, lh, maxScale) {
	const L = Math.max(lw, lh);
	let s = maxScale;
	if (L * s > 512) s = Math.max(1, 512 / L);
	if (L >= 256) s = 1;
	while (L * s > 1024) s /= 2;
	return s;
}

function resizeRGBA (rgba, w, h, nw, nh) {
	const out = Buffer.alloc(nw * nh * 4);
	for (let y = 0; y < nh; y++) {
		const fy = (y + 0.5) * h / nh - 0.5, y0 = Math.max(0, Math.floor(fy)), y1 = Math.min(h - 1, y0 + 1), ty = Math.min(1, Math.max(0, fy - y0));
		for (let x = 0; x < nw; x++) {
			const fx = (x + 0.5) * w / nw - 0.5, x0 = Math.max(0, Math.floor(fx)), x1 = Math.min(w - 1, x0 + 1), tx = Math.min(1, Math.max(0, fx - x0));
			const o = (y * nw + x) * 4;
			// premultiplied bilinear
			let r = 0, g = 0, b = 0, a = 0;
			const pts = [[x0, y0, (1 - tx) * (1 - ty)], [x1, y0, tx * (1 - ty)], [x0, y1, (1 - tx) * ty], [x1, y1, tx * ty]];
			for (const [px, py, k] of pts) {
				const i = (py * w + px) * 4, al = rgba[i + 3] * k;
				r += rgba[i] * al; g += rgba[i + 1] * al; b += rgba[i + 2] * al; a += al;
			}
			if (a > 0) { out[o] = r / a; out[o + 1] = g / a; out[o + 2] = b / a; }
			out[o + 3] = Math.round(a);
		}
	}
	return out;
}

// Downscales by area averaging when shrinking a lot (keeps thin lines).
function shrink (rgba, w, h, nw, nh) {
	if (nw >= w / 2 && nh >= h / 2) return resizeRGBA(rgba, w, h, nw, nh);
	const hw = Math.max(nw, Math.ceil(w / 2)), hh = Math.max(nh, Math.ceil(h / 2));
	return shrink(resizeRGBA(rgba, w, h, hw, hh), hw, hh, nw, nh);
}

async function rasterize (data, format, maxScale, bitmapResolution, classic) {
	format = String(format || '').toLowerCase();
	if (format === 'svg') {
		let svg = Buffer.from(data).toString('utf8');
		// Scratch saves an empty costume as a 0 x 0 picture; it draws nothing, so give it one clear pixel
		if (isEmptySvg(svg)) return { rgba: Buffer.alloc(4), w: 1, h: 1, lw: 1, lh: 1, scale: 1, ox: 0, oy: 0 };
		svg = fixSvgFonts(svg);
		const { w, h } = svgSize(svg);
		const s = chooseScale(w, h, maxScale);
		const f = fonts();
		const r = new (resvg())(svg, {
			fitTo: { mode: 'zoom', value: s },
			font: { fontFiles: f.files, loadSystemFonts: false, defaultFontFamily: f.map['Sans Serif'] || 'Noto Sans' },
			shapeRendering: 2, textRendering: 1, imageRendering: 0,
		});
		const img = r.render();
		const pw = img.width, ph = img.height;
		return { rgba: Buffer.from(img.pixels), w: pw, h: ph, lw: pw / s, lh: ph / s, scale: s, ox: 0, oy: 0 };
	}
	let rgba, pw, ph;
	if (format === 'png') {
		const png = PNG.sync.read(Buffer.from(data));
		rgba = png.data; pw = png.width; ph = png.height;
	} else if (format === 'jpg' || format === 'jpeg') {
		const j = jpeg.decode(Buffer.from(data), { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 1024 });
		rgba = Buffer.from(j.data); pw = j.width; ph = j.height;
	} else throw new Error('unsupported costume format ' + format);
	const res = bitmapResolution || 1;
	const lw = pw / res, lh = ph / res;
	const s = Math.min(res, chooseScale(lw, lh, maxScale));
	const nw = Math.max(1, Math.round(lw * s)), nh = Math.max(1, Math.round(lh * s));
	if (nw !== pw || nh !== ph) rgba = shrink(rgba, pw, ph, nw, nh);
	return { rgba: Buffer.from(rgba), w: nw, h: nh, lw, lh, scale: s, ox: 0, oy: 0 };
}

// ---------------------------------------------------------------- sounds
const MAX_RATE = 22050;

const IMA_STEP = [7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767];
const IMA_INDEX = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];

function decodeImaAdpcm (buf, channels, blockAlign, samplesPerBlock) {
	const blocks = Math.floor(buf.length / blockAlign);
	const out = [];
	for (let c = 0; c < channels; c++) out.push(new Float32Array(blocks * samplesPerBlock));
	let pos = 0;
	for (let bl = 0; bl < blocks; bl++) {
		const base = bl * blockAlign;
		const pred = [], idx = [];
		for (let c = 0; c < channels; c++) {
			pred[c] = buf.readInt16LE(base + c * 4);
			idx[c] = Math.min(88, Math.max(0, buf[base + c * 4 + 2]));
			out[c][pos] = pred[c] / 32768;
		}
		let p = base + 4 * channels;
		let n = 1;
		const emit = (c, nib, at) => {
			let step = IMA_STEP[idx[c]];
			let diff = step >> 3;
			if (nib & 1) diff += step >> 2;
			if (nib & 2) diff += step >> 1;
			if (nib & 4) diff += step;
			if (nib & 8) pred[c] -= diff; else pred[c] += diff;
			pred[c] = Math.max(-32768, Math.min(32767, pred[c]));
			idx[c] = Math.min(88, Math.max(0, idx[c] + IMA_INDEX[nib]));
			if (at < samplesPerBlock) out[c][pos + at] = pred[c] / 32768;
		};
		if (channels === 1) {
			while (p < base + blockAlign && n < samplesPerBlock) {
				const byte = buf[p++];
				emit(0, byte & 15, n++);
				emit(0, byte >> 4, n++);
			}
		} else {
			// stereo: 4 bytes (8 samples) per channel, interleaved
			while (p + 8 <= base + blockAlign && n < samplesPerBlock) {
				for (let c = 0; c < channels; c++) {
					for (let k = 0; k < 4; k++) {
						const byte = buf[p++];
						emit(c, byte & 15, n + k * 2);
						emit(c, byte >> 4, n + k * 2 + 1);
					}
				}
				n += 8;
			}
		}
		pos += samplesPerBlock;
	}
	return out;
}

function decodeWav (buf) {
	if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a WAV file');
	let p = 12, fmt = null, data = null;
	while (p + 8 <= buf.length) {
		const id = buf.toString('ascii', p, p + 4), len = buf.readUInt32LE(p + 4);
		const body = buf.subarray(p + 8, Math.min(buf.length, p + 8 + len));
		if (id === 'fmt ') fmt = body;
		else if (id === 'data') data = body;
		p += 8 + len + (len & 1);
	}
	if (!fmt || !data) throw new Error('WAV without fmt/data');
	let format = fmt.readUInt16LE(0);
	const channels = fmt.readUInt16LE(2), rate = fmt.readUInt32LE(4), blockAlign = fmt.readUInt16LE(12), bits = fmt.readUInt16LE(14);
	if (format === 0xFFFE && fmt.length >= 26) format = fmt.readUInt16LE(24);
	let chans;
	if (format === 0x11) {
		const spb = fmt.length >= 22 ? fmt.readUInt16LE(18) : ((blockAlign - 4 * channels) * 8 / (4 * channels) + 1);
		chans = decodeImaAdpcm(data, channels, blockAlign, spb);
	} else {
		const bps = bits / 8, frames = Math.floor(data.length / (bps * channels));
		chans = [];
		for (let c = 0; c < channels; c++) chans.push(new Float32Array(frames));
		for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) {
			const o = (i * channels + c) * bps;
			let v;
			if (format === 3) v = bits === 64 ? data.readDoubleLE(o) : data.readFloatLE(o);
			else if (bits === 8) v = (data[o] - 128) / 128;
			else if (bits === 16) v = data.readInt16LE(o) / 32768;
			else if (bits === 24) v = ((data[o] | (data[o + 1] << 8) | (data[o + 2] << 16)) << 8 >> 8) / 8388608;
			else v = data.readInt32LE(o) / 2147483648;
			chans[c][i] = v;
		}
	}
	return { rate, chans };
}

async function decodeMp3 (buf) {
	const { MPEGDecoder } = require('mpg123-decoder');
	const d = new MPEGDecoder();
	await d.ready;
	const r = d.decode(new Uint8Array(buf));
	d.free();
	return { rate: r.sampleRate, chans: r.channelData };
}

function toMonoInt16 (chans, rate) {
	const n = chans[0] ? chans[0].length : 0;
	const mono = new Float32Array(n);
	for (const ch of chans) for (let i = 0; i < n; i++) mono[i] += ch[i] / chans.length;
	let outRate = rate, src = mono;
	if (rate > MAX_RATE) {
		outRate = MAX_RATE;
		const m = Math.floor(n * outRate / rate);
		src = new Float32Array(m);
		const k = rate / outRate;
		// simple low-pass (box) while resampling
		for (let i = 0; i < m; i++) {
			const a = i * k, b = a + k;
			let s = 0, cnt = 0;
			for (let j = Math.floor(a); j < Math.ceil(b) && j < n; j++) { s += mono[j]; cnt++; }
			src[i] = cnt ? s / cnt : 0;
		}
	}
	const out = new Int16Array(src.length);
	for (let i = 0; i < src.length; i++) out[i] = Math.max(-32768, Math.min(32767, Math.round(src[i] * 32767)));
	return { rate: outRate, samples: out };
}

async function decodeSound (data, format) {
	const buf = Buffer.from(data);
	format = String(format || '').toLowerCase();
	let d;
	if (format === 'wav' || buf.toString('ascii', 0, 4) === 'RIFF') d = decodeWav(buf);
	else if (format === 'mp3' || buf[0] === 0xFF || buf.toString('ascii', 0, 3) === 'ID3') d = await decodeMp3(buf);
	else throw new Error('unsupported sound format ' + format);
	return toMonoInt16(d.chans, d.rate);
}

module.exports = { rasterize, decodeSound, fonts, fixSvgFonts };
