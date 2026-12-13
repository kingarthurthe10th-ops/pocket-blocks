// Builds small .sb3 test projects that exercise the player. Run: node tests/make_tests.js
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const JSZip = require(path.join(__dirname, '..', 'app', 'node_modules', 'jszip'));

let nextId = 0;
const id = () => 'b' + (nextId++);

function svgAsset (svg) {
	const md5 = crypto.createHash('md5').update(svg).digest('hex');
	return { md5, data: Buffer.from(svg), ext: 'svg' };
}

// tiny block-building helpers: blocks are added to `B`
function S (B) {
	const api = {};
	const add = (opcode, inputs = {}, fields = {}, extra = {}) => {
		const k = id();
		B[k] = { opcode, next: null, parent: null, inputs, fields, shadow: false, topLevel: false, ...extra };
		for (const v of Object.values(inputs)) if (typeof v[1] === 'string' && B[v[1]]) B[v[1]].parent = k;
		return k;
	};
	api.num = n => [1, [4, String(n)]];
	api.txt = s => [1, [10, String(s)]];
	api.blk = k => [3, k, [10, '']];
	api.bool = k => [2, k];
	api.sub = k => [2, k];
	api.menu = (opcode, field, value) => { const k = add(opcode, {}, { [field]: [value, null] }, { shadow: true }); return [1, k]; };
	api.add = add;
	api.chain = (...ks) => { for (let i = 0; i < ks.length - 1; i++) { B[ks[i]].next = ks[i + 1]; B[ks[i + 1]].parent = ks[i]; } return ks[0]; };
	// each new script goes to the right of the last one, so they don't pile up in the editor
	let nScripts = 0;
	api.script = (hat, ...ks) => { B[hat].topLevel = true; B[hat].x = 450 * nScripts++; B[hat].y = 0; api.chain(hat, ...ks); return hat; };
	return api;
}

function sprite (name, costumes, extra = {}) {
	return { isStage: false, name, variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {}, currentCostume: 0,
		costumes, sounds: [], volume: 100, layerOrder: 1, visible: true, x: 0, y: 0, size: 100, direction: 90,
		draggable: false, rotationStyle: 'all around', ...extra };
}
function costume (name, asset, cx, cy) {
	return { name, bitmapResolution: 1, dataFormat: 'svg', assetId: asset.md5, md5ext: asset.md5 + '.svg', rotationCenterX: cx, rotationCenterY: cy };
}

async function writeSb3 (file, project, assets) {
	const zip = new JSZip();
	zip.file('project.json', JSON.stringify(project));
	for (const a of assets) zip.file(a.md5 + '.' + a.ext, a.data);
	fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
	console.log('wrote', file);
}

function dualConfig (settings) {
	return {
		c1: { blockId: null, x: 0, y: 0, width: 300, height: 200, minimized: false,
			text: 'Configuration for https://turbowarp.org/\n' + JSON.stringify({ width: 400, height: 480 }) + ' // _twconfig_' },
		c2: { blockId: null, x: 0, y: 220, width: 300, height: 200, minimized: false,
			text: 'Pocket Blocks 3DS settings\n' + JSON.stringify(settings) },
	};
}

async function basic () {
	nextId = 0;
	const bg = svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="480" viewBox="0 0 400 480"><rect width="400" height="240" fill="#bfe3ff"/><rect y="240" width="400" height="240" fill="#d8f5c8"/><circle cx="330" cy="60" r="30" fill="#ffd84a"/><text x="200" y="400" font-family="Sans Serif" font-size="20" text-anchor="middle" fill="#2a6">bottom screen</text></svg>');
	const ball = svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40"><circle cx="20" cy="20" r="18" fill="#f55" stroke="#922" stroke-width="3"/><circle cx="14" cy="13" r="5" fill="#fff"/></svg>');
	const box = svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50" viewBox="0 0 50 50"><rect x="2" y="2" width="46" height="46" rx="8" fill="#47f" stroke="#124" stroke-width="3"/><text x="25" y="33" font-family="Pixel" font-size="18" text-anchor="middle" fill="#fff">3DS</text></svg>');

	const stage = { isStage: true, name: 'Stage', variables: { v1: ['score', 0] }, lists: { l1: ['log', ['hello', 2, 'three']] }, broadcasts: { m1: 'ping' },
		blocks: {}, comments: dualConfig({ title: 'PB Test Basic', author: 'Pocket Blocks tests' }), currentCostume: 0,
		costumes: [costume('sky', bg, 200, 240)], sounds: [], volume: 100, layerOrder: 0, tempo: 60 };

	const ballS = sprite('Ball', [costume('ball', ball, 20, 20)], { x: 0, y: 120, direction: 45, layerOrder: 2 });
	const bb = S(ballS.blocks);
	bb.script(bb.add('event_whenflagclicked'),
		bb.add('pen_setPenSizeTo', { SIZE: bb.num(3) }),
		bb.add('pen_penDown'),
		bb.add('looks_say', { MESSAGE: bb.txt('Hello 3DS!') }),
		bb.add('control_forever', { SUBSTACK: bb.sub(bb.chain(
			bb.add('motion_movesteps', { STEPS: bb.num(6) }),
			bb.add('motion_ifonedgebounce'),
			bb.add('data_changevariableby', { VALUE: bb.num(1) }, { VARIABLE: ['score', 'v1'] }),
			bb.add('pen_changePenColorParamBy', { COLOR_PARAM: bb.menu('pen_menu_colorParam', 'colorParam', 'color'), VALUE: bb.num(1) }),
		)) }));

	const boxS = sprite('Box', [costume('box', box, 25, 25)], { x: 0, y: -120, layerOrder: 3 });
	const xb = S(boxS.blocks);
	const ifTouch = xb.add('control_if', {
		CONDITION: xb.bool(xb.add('sensing_mousedown')),
		SUBSTACK: xb.sub(xb.add('motion_goto', { TO: xb.menu('motion_goto_menu', 'TO', '_mouse_') })),
	});
	const sayPos = xb.add('looks_say', { MESSAGE: [3, xb.add('operator_join', { STRING1: xb.txt('y='), STRING2: [3, xb.add('motion_yposition'), [10, '']] }), [10, ''] ] });
	xb.script(xb.add('event_whenflagclicked'),
		xb.add('control_forever', { SUBSTACK: xb.sub(xb.chain(ifTouch, xb.add('motion_turnright', { DEGREES: xb.num(3) }), sayPos)) }));

	const project = { targets: [stage, ballS, boxS], monitors: [
		{ id: 'v1', mode: 'default', opcode: 'data_variable', params: { VARIABLE: 'score' }, spriteName: null, value: 0, width: 0, height: 0, x: 5, y: 5, visible: true },
		{ id: 'l1', mode: 'list', opcode: 'data_listcontents', params: { LIST: 'log' }, spriteName: null, value: [], width: 100, height: 120, x: 290, y: 250, visible: true },
	], extensions: ['pen'], meta: { semver: '3.0.0', vm: '0.2.0', agent: 'pb-tests' } };
	await writeSb3(path.join(__dirname, 'basic.sb3'), project, [bg, ball, box]);
}


// Pen on the top screen (and across both): edge lines, thick/see-through lines, dots, stamps, erase all,
// a 2400-segment spiral drawn in one frame (custom block without screen refresh). classic = 480x360 version.
async function pentest (classicMode = false) {
	nextId = 0;
	const W = classicMode ? 240 : 200, TOP = classicMode ? 180 : 240, BOT = classicMode ? -180 : -240;
	const bg = classicMode
		? svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect width="480" height="360" fill="#fffbe8"/></svg>')
		: svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="480" viewBox="0 0 400 480"><rect width="400" height="240" fill="#fffbe8"/><rect y="240" width="400" height="240" fill="#eef8ff"/></svg>');
	const star = svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40"><path d="M20 2 L25 15 L39 15 L28 24 L32 38 L20 30 L8 38 L12 24 L1 15 L15 15 Z" fill="#fc0" stroke="#a60" stroke-width="2"/></svg>');
	const settings = { title: classicMode ? 'PB Test Pen Classic' : 'PB Test Pen', author: 'Pocket Blocks tests' };
	const stage = { isStage: true, name: 'Stage', variables: {}, lists: {}, broadcasts: {},
		blocks: {}, comments: classicMode ? { c2: { blockId: null, x: 0, y: 0, width: 300, height: 200, minimized: false, text: 'Pocket Blocks 3DS settings\n' + JSON.stringify(settings) } } : dualConfig(settings),
		currentCostume: 0, costumes: [costume('bg', bg, classicMode ? 240 : 200, classicMode ? 180 : 240)], sounds: [], volume: 100, layerOrder: 0, tempo: 60 };
	const penS = sprite('Pen', [costume('star', star, 20, 20)], { x: 0, y: 0, layerOrder: 1, visible: false });
	const b = S(penS.blocks);
	const go = (x, y) => b.add('motion_gotoxy', { X: b.num(x), Y: b.num(y) });
	const size = n => b.add('pen_setPenSizeTo', { SIZE: b.num(n) });
	const param = (p, v) => b.add('pen_setPenColorParamTo', { COLOR_PARAM: b.menu('pen_menu_colorParam', 'colorParam', p), VALUE: b.num(v) });
	const line = (x0, y0, x1, y1) => [go(x0, y0), b.add('pen_penDown'), go(x1, y1), b.add('pen_penUp')];
	// custom block "spiral", run without screen refresh: 2400 short segments in one frame
	const proto = b.add('procedures_prototype', {}, {}, { shadow: true, mutation: { tagName: 'mutation', children: [], proccode: 'spiral', argumentids: '[]', argumentnames: '[]', argumentdefaults: '[]', warp: 'true' } });
	const def = b.add('procedures_definition', { custom_block: [1, proto] });
	b.script(def, size(1), param('color', 60), go(W * 0.55, TOP * 0.5), b.add('pen_penDown'),
		b.add('control_repeat', { TIMES: b.num(2400), SUBSTACK: b.sub(b.chain(
			b.add('motion_movesteps', { STEPS: b.num(0.35) }),
			b.add('motion_turnright', { DEGREES: b.num(3) }),
			b.add('pen_changePenColorParamBy', { COLOR_PARAM: b.menu('pen_menu_colorParam', 'colorParam', 'color'), VALUE: b.num(0.04) }))) }),
		b.add('pen_penUp'));
	b.script(b.add('event_whenflagclicked'),
		b.add('pen_clear'), b.add('pen_penUp'), b.add('motion_pointindirection', { DIRECTION: b.num(90) }),
		// a line that must be erased
		size(6), param('color', 0), ...line(-W + 20, TOP - 60, W - 20, TOP - 120),
		b.add('control_wait', { DURATION: b.num(0.3) }), b.add('pen_clear'),
		// thin lines along every edge of the top screen
		size(1), param('color', 0), param('saturation', 100), param('brightness', 100), param('transparency', 0),
		...line(-W, TOP - 1, W - 1, TOP - 1), ...line(W - 1, TOP - 1, W - 1, classicMode ? BOT : 1),
		...line(W - 1, classicMode ? BOT + 1 : 1, -W, classicMode ? BOT + 1 : 1), ...line(-W, classicMode ? BOT : 1, -W, TOP - 1),
		// thick green and see-through blue lines that cross
		size(12), param('color', 33), ...line(-W + 30, TOP - 30, -20, TOP * 0.25 + 20),
		size(20), param('color', 66), param('transparency', 50), ...line(-W + 30, TOP * 0.25 + 20, -20, TOP - 30),
		param('transparency', 0),
		// dots: pen down + up without moving
		size(25), param('color', 85), go(W - 60, TOP - 40), b.add('pen_penDown'), b.add('pen_penUp'),
		size(2), go(W - 100, TOP - 40), b.add('pen_penDown'), b.add('pen_penUp'),
		// stamps
		go(-W + 50, TOP * 0.2), b.add('pen_stamp'),
		b.add('motion_turnright', { DEGREES: b.num(45) }), b.add('looks_setsizeto', { SIZE: b.num(200) }), go(-W + 110, TOP * 0.2), b.add('pen_stamp'),
		b.add('looks_setsizeto', { SIZE: b.num(100) }), b.add('motion_pointindirection', { DIRECTION: b.num(90) }),
		// a line from the top screen down to the bottom screen
		size(4), param('color', 0), ...line(-60, TOP - 20, 60, BOT + 20),
		// stamp on the bottom screen
		go(classicMode ? 150 : 100, BOT + 60), b.add('pen_stamp'),
		b.add('procedures_call', {}, {}, { mutation: { tagName: 'mutation', children: [], proccode: 'spiral', argumentids: '[]', warp: 'true' } }));
	const project = { targets: [stage, penS], monitors: [], extensions: ['pen'], meta: { semver: '3.0.0', vm: '0.2.0', agent: 'pb-tests' } };
	await writeSb3(path.join(__dirname, classicMode ? 'pen_classic.sb3' : 'pen.sb3'), project, [bg, star]);
}

// The top pen layer: a red line and a stamp on the top layer, a green line on the normal layer (always behind the
// boxes). Phases 1.5 s apart move the top layer: 1 front, 2 backward 1 (over A, under B), 3 back, 4 forward 1,
// 5 box B goes to back (top layer over both again), 6 erase top layer. A clone draws on the top layer too.
async function penlayers () {
	nextId = 0;
	const bg = svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="480" viewBox="0 0 400 480"><rect width="400" height="240" fill="#fffbe8"/><rect y="240" width="400" height="240" fill="#eef8ff"/></svg>');
	const sq = fill => svgAsset(`<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 100 100"><rect x="2" y="2" width="96" height="96" rx="10" fill="${fill}" stroke="#000" stroke-width="4"/></svg>`);
	const sqA = sq('#4a7cff'), sqB = sq('#ff9a2e');
	const star = svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40"><path d="M20 2 L25 15 L39 15 L28 24 L32 38 L20 30 L8 38 L12 24 L1 15 L15 15 Z" fill="#c3f" stroke="#606" stroke-width="2"/></svg>');
	const dot = svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="6" height="6" viewBox="0 0 6 6"><rect width="6" height="6" fill="#000"/></svg>');
	const stage = { isStage: true, name: 'Stage', variables: { v1: ['phase', 0], v2: ['probe', ''] }, lists: {}, broadcasts: {},
		blocks: {}, comments: dualConfig({ title: 'PB Test Pen Layers', author: 'Pocket Blocks tests' }), currentCostume: 0,
		costumes: [costume('bg', bg, 200, 240)], sounds: [], volume: 100, layerOrder: 0, tempo: 60 };
	const boxA = sprite('A', [costume('a', sqA, 50, 50)], { x: -70, y: 120, layerOrder: 1 });
	const boxB = sprite('B', [costume('b', sqB, 50, 50)], { x: 70, y: 120, layerOrder: 2 });
	const probe = sprite('Probe', [costume('dot', dot, 3, 3)], { x: -170, y: 120, layerOrder: 3 });
	const painter = sprite('Painter', [costume('star', star, 20, 20)], { x: 0, y: 0, layerOrder: 4, visible: false });
	const b = S(painter.blocks);
	const go = (x, y) => b.add('motion_gotoxy', { X: b.num(x), Y: b.num(y) });
	const param = (p, v) => b.add('pen_setPenColorParamTo', { COLOR_PARAM: b.menu('pen_menu_colorParam', 'colorParam', p), VALUE: b.num(v) });
	const layer = l => b.add('pen_drawOnLayer', {}, { LAYER: [l, null] });
	const setPhase = n => b.add('data_setvariableto', { VALUE: b.txt(n) }, { VARIABLE: ['phase', 'v1'] });
	const wait = () => b.add('control_wait', { DURATION: b.num(1.5) });
	b.script(b.add('event_whenflagclicked'),
		b.add('pen_clear'), b.add('pen_penUp'), setPhase(1),
		layer('top'), b.add('pen_setPenSizeTo', { SIZE: b.num(24) }), param('color', 0), param('transparency', 0),
		go(-190, 120), b.add('pen_penDown'), go(190, 120), b.add('pen_penUp'),
		go(0, 175), b.add('pen_stamp'),
		// made while drawing on the top layer: the clone inherits it
		b.add('control_create_clone_of', { CLONE_OPTION: b.menu('control_create_clone_of_menu', 'CLONE_OPTION', '_myself_') }),
		layer('normal'), param('color', 33), go(-190, 85), b.add('pen_penDown'), go(190, 85), b.add('pen_penUp'),
		wait(), setPhase(2), b.add('pen_topLayerForwardBackward', { NUM: b.num(1) }, { FORWARD_BACKWARD: ['backward', null] }),
		wait(), setPhase(3), b.add('pen_topLayerFrontBack', {}, { FRONT_BACK: ['back', null] }),
		wait(), setPhase(4), b.add('pen_topLayerForwardBackward', { NUM: b.num(1) }, { FORWARD_BACKWARD: ['forward', null] }),
		wait(), setPhase(5), b.add('event_broadcast', { BROADCAST_INPUT: [1, [11, 'B back', 'm1']] }),
		wait(), setPhase(6), b.add('pen_clearLayer', {}, { LAYER: ['top', null] }));
	stage.broadcasts.m1 = 'B back';
	b.script(b.add('control_start_as_clone'),
		param('color', 70), b.add('pen_setPenSizeTo', { SIZE: b.num(10) }),
		go(-190, 150), b.add('pen_penDown'), go(190, 150), b.add('pen_penUp'));
	const bb = S(boxB.blocks);
	bb.script(bb.add('event_whenbroadcastreceived', {}, { BROADCAST_OPTION: ['B back', 'm1'] }),
		bb.add('looks_gotofrontback', {}, { FRONT_BACK: ['back', null] }));
	const pb = S(probe.blocks);
	pb.script(pb.add('event_whenflagclicked'), pb.add('control_wait', { DURATION: pb.num(0.5) }),
		pb.add('data_setvariableto', { VALUE: [2, pb.add('sensing_touchingcolor', { COLOR: [1, [9, '#ff0000']] })] }, { VARIABLE: ['probe', 'v2'] }));
	const project = { targets: [stage, boxA, boxB, probe, painter], monitors: [
		{ id: 'v1', mode: 'default', opcode: 'data_variable', params: { VARIABLE: 'phase' }, spriteName: null, value: 0, width: 0, height: 0, x: 5, y: 250, visible: true },
		{ id: 'v2', mode: 'default', opcode: 'data_variable', params: { VARIABLE: 'probe' }, spriteName: null, value: '', width: 0, height: 0, x: 5, y: 280, visible: true },
	], extensions: ['pen'], meta: { semver: '3.0.0', vm: '0.2.0', agent: 'pb-tests' } };
	await writeSb3(path.join(__dirname, 'pen_layers.sb3'), project, [bg, sqA, sqB, star, dot]);
}

// "touching color" against pen drawings (on the top pen layer): a probe scans across a horizontal line, a vertical
// line and a line on the touch screen; the y and x positions where it touches red are saved to SD (run_tests.sh pentouch).
async function pentouch () {
	nextId = 0;
	const bg = svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="480" viewBox="0 0 400 480"><rect width="400" height="480" fill="#ffffff"/></svg>');
	const dot = svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2" viewBox="0 0 2 2"><rect width="2" height="2" fill="#000"/></svg>');
	const stage = { isStage: true, name: 'Stage', variables: { v1: ['ys', ''], v2: ['xs', ''] }, lists: {}, broadcasts: {},
		blocks: {}, comments: dualConfig({ title: 'PB Test Pen Touch', author: 'Pocket Blocks tests' }), currentCostume: 0,
		costumes: [costume('bg', bg, 200, 240)], sounds: [], volume: 100, layerOrder: 0, tempo: 60 };
	const pr = sprite('Probe', [costume('dot', dot, 1, 1)], { x: 0, y: 0, layerOrder: 1 });
	const b = S(pr.blocks);
	const go = (x, y) => b.add('motion_gotoxy', { X: b.num(x), Y: b.num(y) });
	const param = (p, v) => b.add('pen_setPenColorParamTo', { COLOR_PARAM: b.menu('pen_menu_colorParam', 'colorParam', p), VALUE: b.num(v) });
	const touch = () => b.add('sensing_touchingcolor', { COLOR: [1, [9, '#ff0000']] });
	const join = (a, c) => b.add('operator_join', { STRING1: a, STRING2: c });
	const rv = (n, id) => [3, [12, n, id], [10, '']];
	b.script(b.add('event_whenflagclicked'),
		b.add('pen_clear'), b.add('pen_drawOnLayer', {}, { LAYER: ['top', null] }),
		b.add('pen_setPenSizeTo', { SIZE: b.num(4) }), param('color', 0),
		go(-150, 120), b.add('pen_penDown'), go(-50, 120), b.add('pen_penUp'),
		go(60, 60), b.add('pen_penDown'), go(60, 200), b.add('pen_penUp'),
		go(100, -60), b.add('pen_penDown'), go(150, -60), b.add('pen_penUp'),
		b.add('control_wait', { DURATION: b.num(0.5) }),
		b.add('data_setvariableto', { VALUE: b.txt('') }, { VARIABLE: ['ys', 'v1'] }),
		go(-100, 100),
		b.add('control_repeat', { TIMES: b.num(41), SUBSTACK: b.sub(b.chain(
			b.add('control_if', { CONDITION: b.bool(touch()), SUBSTACK: b.sub(b.add('data_setvariableto', { VALUE: [3, join(rv('ys', 'v1'), [3, join(b.txt(' '), [3, b.add('motion_yposition'), [10, '']]), [10, '']]), [10, '']] }, { VARIABLE: ['ys', 'v1'] })) }),
			b.add('motion_changeyby', { DY: b.num(1) }))) }),
		go(40, 120),
		b.add('control_repeat', { TIMES: b.num(41), SUBSTACK: b.sub(b.chain(
			b.add('control_if', { CONDITION: b.bool(touch()), SUBSTACK: b.sub(b.add('data_setvariableto', { VALUE: [3, join(rv('xs', 'v2'), [3, join(b.txt(' '), [3, b.add('motion_xposition'), [10, '']]), [10, '']]), [10, '']] }, { VARIABLE: ['xs', 'v2'] })) }),
			b.add('motion_changexby', { DX: b.num(1) }))) }),
		go(125, -80),
		b.add('control_repeat', { TIMES: b.num(41), SUBSTACK: b.sub(b.chain(
			b.add('control_if', { CONDITION: b.bool(touch()), SUBSTACK: b.sub(b.add('data_setvariableto', { VALUE: [3, join(rv('ys', 'v1'), [3, join(b.txt(' b'), [3, b.add('motion_yposition'), [10, '']]), [10, '']]), [10, '']] }, { VARIABLE: ['ys', 'v1'] })) }),
			b.add('motion_changeyby', { DY: b.num(1) }))) }),
		b.add('n3ds_saveData', { VALUE: [3, join(rv('ys', 'v1'), [3, join(b.txt(' | x'), rv('xs', 'v2')), [10, '']]), [10, '']], KEY: b.txt('result') }));
	const project = { targets: [stage, pr], monitors: [], extensions: ['pen', 'n3ds'], meta: { semver: '3.0.0', vm: '0.2.0', agent: 'pb-tests' } };
	await writeSb3(path.join(__dirname, 'pen_touch.sb3'), project, [bg, dot]);
}

// Logic checks: each check adds "name=value" to list "out"; at the end the list is saved to SD as key "result".
async function logic () {
	nextId = 0;
	const dot = svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20"><rect width="20" height="20" fill="#0a0"/></svg>');
	const dot2 = svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="30" height="20" viewBox="0 0 30 20"><rect width="30" height="20" fill="#a00"/></svg>');
	const bg = svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="480" viewBox="0 0 400 480"><rect width="400" height="480" fill="#fff"/></svg>');
	const stage = { isStage: true, name: 'Stage', variables: { vc: ['count', 0], vt: ['tmp', 0], vr: ['ret', 0], vf: ['fired', 0], vd: ['firedDuring', 0] }, lists: { lo: ['out', []], ll: ['L', []] },
		broadcasts: { m1: 'go', m2: 'other' }, blocks: {}, comments: dualConfig({ title: 'PB Test Logic' }), currentCostume: 0,
		costumes: [costume('white', bg, 200, 240)], sounds: [], volume: 100, layerOrder: 0, tempo: 60 };
	const A = sprite('A', [costume('a1', dot, 10, 10), costume('a2', dot2, 15, 10)], { x: 0, y: 100, layerOrder: 1 });
	const Bs = sprite('B', [costume('b1', dot, 10, 10)], { x: 5, y: 100, layerOrder: 2 });
	const b = S(A.blocks);
	const OUT = ['out', 'lo'];
	const R = k => [3, k, [10, '']];
	const put = (name, valueInput) => b.add('data_addtolist', { ITEM: R(b.add('operator_join', { STRING1: b.txt(name + '='), STRING2: valueInput })) }, { LIST: OUT });
	const op2 = (opcode, a, c, n1 = 'NUM1', n2 = 'NUM2') => R(b.add(opcode, { [n1]: a, [n2]: c }));
	const varR = (name, vid) => [3, [12, name, vid], [10, '']];
	const listL = ['L', 'll'];
	const math = (op, n) => R(b.add('operator_mathop', { NUM: b.num(n) }, { OPERATOR: [op, null] }));

	// custom block: fact (n) — warp, recursive, returns via var "ret"
	const protoArg = b.add('argument_reporter_string_number', {}, { VALUE: ['n', null] }, { shadow: true });
	const proto = b.add('procedures_prototype', { argn: [1, protoArg] }, {}, { shadow: true, mutation: { tagName: 'mutation', children: [], proccode: 'fact %s', argumentids: '["argn"]', argumentnames: '["n"]', argumentdefaults: '[""]', warp: 'true' } });
	const def = b.add('procedures_definition', { custom_block: [1, proto] });
	const argN = () => R(b.add('argument_reporter_string_number', {}, { VALUE: ['n', null] }));
	const call = (inp) => b.add('procedures_call', { argn: inp }, {}, { mutation: { tagName: 'mutation', children: [], proccode: 'fact %s', argumentids: '["argn"]', warp: 'true' } });
	b.script(def, b.add('control_if_else', {
		CONDITION: b.bool(b.add('operator_lt', { OPERAND1: argN(), OPERAND2: b.num(2) })),
		SUBSTACK: b.sub(b.add('data_setvariableto', { VALUE: b.num(1) }, { VARIABLE: ['ret', 'vr'] })),
		SUBSTACK2: b.sub(b.chain(
			call(op2('operator_subtract', argN(), b.num(1))),
			b.add('data_setvariableto', { VALUE: op2('operator_multiply', varR('ret', 'vr'), argN()) }, { VARIABLE: ['ret', 'vr'] }))),
	}));

	// custom reporter: fib (n) — warp, recursive, uses "return"
	const fArg = b.add('argument_reporter_string_number', {}, { VALUE: ['n', null] }, { shadow: true });
	const fProto = b.add('procedures_prototype', { argf: [1, fArg] }, {}, { shadow: true, mutation: { tagName: 'mutation', children: [], proccode: 'fib %s', argumentids: '["argf"]', argumentnames: '["n"]', argumentdefaults: '[""]', warp: 'true', return: '1' } });
	const fDef = b.add('procedures_definition_return', { custom_block: [1, fProto] });
	const fN = () => R(b.add('argument_reporter_string_number', {}, { VALUE: ['n', null] }));
	const fCall = inp => R(b.add('procedures_call', { argf: inp }, {}, { mutation: { tagName: 'mutation', children: [], proccode: 'fib %s', argumentids: '["argf"]', warp: 'true', return: '1' } }));
	b.script(fDef,
		b.add('control_if', { CONDITION: b.bool(b.add('operator_lt', { OPERAND1: fN(), OPERAND2: b.num(2) })),
			SUBSTACK: b.sub(b.add('procedures_return', { VALUE: fN() })) }),
		b.add('procedures_return', { VALUE: op2('operator_add', fCall(op2('operator_subtract', fN(), b.num(1))), fCall(op2('operator_subtract', fN(), b.num(2)))) }));

	const checks = [
		b.add('data_deletealloflist', {}, { LIST: OUT }),
		put('add', op2('operator_add', b.num(0.1), b.num(0.2))),
		put('div0', op2('operator_divide', b.num(1), b.num(0))),
		put('negdiv0', op2('operator_divide', b.num(-1), b.num(0))),
		put('zerodiv0', op2('operator_divide', b.num(0), b.num(0))),
		put('strmul', op2('operator_multiply', b.txt('abc'), b.num(1))),
		put('mod', op2('operator_mod', b.num(-7), b.num(3))),
		put('modf', op2('operator_mod', b.num(5.5), b.num(-2))),
		put('round', R(b.add('operator_round', { NUM: b.num(2.5) }))),
		put('roundneg', R(b.add('operator_round', { NUM: b.num(-2.5) }))),
		put('letter', R(b.add('operator_letter_of', { LETTER: b.num(2), STRING: b.txt('héllo') }))),
		put('len', R(b.add('operator_length', { STRING: b.txt('héllo') }))),
		put('eqcase', op2('operator_equals', b.txt('Apple'), b.txt('apple'), 'OPERAND1', 'OPERAND2')),
		put('ltnum', op2('operator_lt', b.txt('10'), b.txt('9'), 'OPERAND1', 'OPERAND2')),
		put('ltstr', op2('operator_lt', b.txt('a'), b.txt('B'), 'OPERAND1', 'OPERAND2')),
		put('eqspace', op2('operator_equals', b.txt(' 5 '), b.num(5), 'OPERAND1', 'OPERAND2')),
		put('eqempty', op2('operator_equals', b.txt(''), b.num(0), 'OPERAND1', 'OPERAND2')),
		put('sin', math('sin', 30)),
		put('cos', math('cos', 90)),
		put('tan', math('tan', 90)),
		put('sqrtneg', math('sqrt', -1)),
		put('ln0', math('ln', 0)),
		put('exp', math('e ^', 1)),
		put('big', op2('operator_multiply', b.num(1e20), b.num(100))),
		put('small', op2('operator_divide', b.num(1), b.num(3e7))),
		put('hex', op2('operator_add', b.txt('0x10'), b.num(0))),
		put('ws', op2('operator_add', b.txt(' 5 '), b.num(1))),
		put('notp1', op2('operator_add', R(b.add('operator_not', {})), b.num(1))),
		put('contains', R(b.add('operator_contains', { STRING1: b.txt('Hello'), STRING2: b.txt('LL') }))),
		put('negzero', op2('operator_multiply', b.num(-1), b.num(0))),
		put('intdiv', op2('operator_divide', b.num(10), b.num(4))),
		// lists
		b.add('data_deletealloflist', {}, { LIST: listL }),
		b.add('data_addtolist', { ITEM: b.txt('a') }, { LIST: listL }),
		b.add('data_addtolist', { ITEM: b.txt('b') }, { LIST: listL }),
		b.add('data_addtolist', { ITEM: b.txt('c') }, { LIST: listL }),
		put('lc1', [3, [13, 'L', 'll'], [10, '']]),
		b.add('data_insertatlist', { ITEM: b.txt('xy'), INDEX: b.num(2) }, { LIST: listL }),
		put('lc2', [3, [13, 'L', 'll'], [10, '']]),
		b.add('data_deleteoflist', { INDEX: b.txt('last') }, { LIST: listL }),
		b.add('data_replaceitemoflist', { INDEX: b.num(1), ITEM: b.txt('Z') }, { LIST: listL }),
		put('lc3', [3, [13, 'L', 'll'], [10, '']]),
		put('litem0', R(b.add('data_itemoflist', { INDEX: b.num(0) }, { LIST: listL }))),
		put('lidx', R(b.add('data_itemnumoflist', { ITEM: b.txt('XY') }, { LIST: listL }))),
		put('llen', R(b.add('data_lengthoflist', {}, { LIST: listL }))),
		put('lhas', R(b.add('data_listcontainsitem', { ITEM: b.txt('z') }, { LIST: listL }))),
		// control
		b.add('data_setvariableto', { VALUE: b.num(0) }, { VARIABLE: ['tmp', 'vt'] }),
		b.add('control_repeat', { TIMES: b.num(10), SUBSTACK: b.sub(b.add('data_changevariableby', { VALUE: b.num(1) }, { VARIABLE: ['tmp', 'vt'] })) }),
		put('repeat', varR('tmp', 'vt')),
		call(b.num(10)),
		put('fact', varR('ret', 'vr')),
		call(b.num(20)),
		put('fact20', varR('ret', 'vr')),
		put('fib', fCall(b.num(15))),
		put('noret', R(b.add('procedures_call', { argn: b.num(3) }, {}, { mutation: { tagName: 'mutation', children: [], proccode: 'fact %s', argumentids: '["argn"]', warp: 'true' } }))),
		// sensing / looks
		put('touch', R(b.add('sensing_touchingobject', { TOUCHINGOBJECTMENU: b.menu('sensing_touchingobjectmenu', 'TOUCHINGOBJECTMENU', 'B') }))),
		put('dist', R(b.add('operator_round', { NUM: R(b.add('sensing_distanceto', { DISTANCETOMENU: b.menu('sensing_distancetomenu', 'DISTANCETOMENU', 'B') })) }))),
		b.add('looks_nextcostume'),
		put('cos#', R(b.add('looks_costumenumbername', {}, { NUMBER_NAME: ['number', null] }))),
		put('cosname', R(b.add('looks_costumenumbername', {}, { NUMBER_NAME: ['name', null] }))),
		b.add('looks_switchcostumeto', { COSTUME: b.num(5) }),
		put('coswrap', R(b.add('looks_costumenumbername', {}, { NUMBER_NAME: ['number', null] }))),
		b.add('looks_setsizeto', { SIZE: b.num(100000) }),
		put('sizemax', R(b.add('looks_size'))),
		b.add('looks_setsizeto', { SIZE: b.num(100) }),
		b.add('motion_pointindirection', { DIRECTION: b.num(-190) }),
		put('dir', R(b.add('motion_direction'))),
		b.add('motion_gotoxy', { X: b.num(1000), Y: b.num(1000) }),
		put('fx', R(b.add('motion_xposition'))),
		put('fy', R(b.add('motion_yposition'))),
		b.add('motion_gotoxy', { X: b.num(0), Y: b.num(100) }),
		put('ofB', R(b.add('sensing_of', { OBJECT: b.menu('sensing_of_object_menu', 'OBJECT', 'B') }, { PROPERTY: ['x position', null] }))),
		// clones and broadcasts
		b.add('data_setvariableto', { VALUE: b.num(0) }, { VARIABLE: ['count', 'vc'] }),
		b.add('control_repeat', { TIMES: b.num(5), SUBSTACK: b.sub(b.add('control_create_clone_of', { CLONE_OPTION: b.menu('control_create_clone_of_menu', 'CLONE_OPTION', 'B') })) }),
		b.add('control_wait', { DURATION: b.num(0.3) }),
		put('clones', varR('count', 'vc')),
		b.add('event_broadcastandwait', { BROADCAST_INPUT: [1, [11, 'go', 'm1']] }),
		put('bwait', varR('tmp', 'vt')),
		put('timer', R(b.add('operator_gt', { OPERAND1: R(b.add('sensing_timer')), OPERAND2: b.num(0.3) }))),
		// "when timer > 0.0.1" must not fire while a script resets the timer every frame; it fires once that stops
		put('timerhat', R(b.add('operator_join', { STRING1: varR('firedDuring', 'vd'), STRING2: R(b.add('operator_join', { STRING1: b.txt(','), STRING2: varR('fired', 'vf') })) }))),
		// backlight off and on again (gsp::Lcd is opened just for each change; must not hang or fail)
		b.add('n3ds_backlight', { SCREEN: b.txt('bottom'), ONOFF: b.txt('off') }),
		b.add('n3ds_backlight', { SCREEN: b.txt('bottom'), ONOFF: b.txt('on') }),
		put('backlight', b.txt('ok')),
		// a hidden sprite still touches the edge (and the mouse), as in Scratch
		b.add('looks_hide'),
		b.add('motion_setx', { X: b.num(300) }),
		put('hiddenedge', R(b.add('sensing_touchingobject', { TOUCHINGOBJECTMENU: b.menu('sensing_touchingobjectmenu', 'TOUCHINGOBJECTMENU', '_edge_') }))),
		b.add('motion_setx', { X: b.num(0) }),
		b.add('looks_show'),
		b.add('n3ds_saveData', { VALUE: [3, [13, 'out', 'lo'], [10, '']], KEY: b.txt('result') }),
		b.add('looks_say', { MESSAGE: b.txt('done') }),
	];
	b.script(b.add('event_whenflagclicked'), ...checks);

	const c = S(Bs.blocks);
	c.script(c.add('event_whenflagclicked'),
		c.add('data_setvariableto', { VALUE: c.num(0) }, { VARIABLE: ['fired', 'vf'] }),
		c.add('control_repeat', { TIMES: c.num(8), SUBSTACK: c.sub(c.add('sensing_resettimer')) }),
		c.add('data_setvariableto', { VALUE: [3, [12, 'fired', 'vf'], [10, '']] }, { VARIABLE: ['firedDuring', 'vd'] }));
	c.script(c.add('event_whengreaterthan', { VALUE: c.txt('0.0.1') }, { WHENGREATERTHANMENU: ['TIMER', null] }),
		c.add('data_changevariableby', { VALUE: c.num(1) }, { VARIABLE: ['fired', 'vf'] }));
	c.script(c.add('control_start_as_clone'), c.add('data_changevariableby', { VALUE: c.num(1) }, { VARIABLE: ['count', 'vc'] }), c.add('control_delete_this_clone'));
	c.script(c.add('event_whenbroadcastreceived', {}, { BROADCAST_OPTION: ['go', 'm1'] }),
		c.add('control_wait', { DURATION: c.num(0.2) }),
		c.add('data_setvariableto', { VALUE: c.txt('got it') }, { VARIABLE: ['tmp', 'vt'] }));

	const project = { targets: [stage, A, Bs], monitors: [
		{ id: 'lo', mode: 'list', opcode: 'data_listcontents', params: { LIST: 'out' }, spriteName: null, value: [], width: 380, height: 220, x: 10, y: 250, visible: true },
	], extensions: ['n3ds'], meta: { semver: '3.0.0', vm: '0.2.0', agent: 'pb-tests' } };
	await writeSb3(path.join(__dirname, 'logic.sb3'), project, [dot, dot2, bg]);
}


// Network: hosts an online room; tests/net_peer.js joins it from the PC and both log what they get.
async function nettest (netMode = 'online', file = 'nettest.sb3') {
	nextId = 0;
	const bg = svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="480" viewBox="0 0 400 480"><rect width="400" height="480" fill="#eef"/></svg>');
	const dot = svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20"><circle cx="10" cy="10" r="9" fill="#0a7"/></svg>');
	const server = process.env.PB_TEST_SERVER || '127.0.0.1:47899';
	const stage = { isStage: true, name: 'Stage', variables: { vn: ['cnt', 0] }, lists: { lg: ['log', []] }, broadcasts: {}, blocks: {},
		comments: dualConfig({ title: 'PB Test Net', server }), currentCostume: 0,
		costumes: [costume('bg', bg, 200, 240)], sounds: [], volume: 100, layerOrder: 0, tempo: 60 };
	const A = sprite('A', [costume('a', dot, 10, 10)], { x: 0, y: 100, layerOrder: 1 });
	const b = S(A.blocks);
	const LOG = ['log', 'lg'];
	const R = k => [3, k, [10, '']];
	const put = (name, valueInput) => b.add('data_addtolist', { ITEM: R(b.add('operator_join', { STRING1: b.txt(name + '='), STRING2: valueInput })) }, { LIST: LOG });
	const mode = v => ({ MODE: [v, null] });
	b.script(b.add('event_whenflagclicked'),
		b.add('data_deletealloflist', {}, { LIST: LOG }),
		b.add('net_host', { ROOM: b.txt('pbtest') }, mode(netMode)),
		put('hosted', R(b.add('net_connected'))),
		put('me', R(b.add('net_myNumber'))),
		b.add('net_setShared', { NAME: b.txt('x'), VALUE: b.num(42) }),
		b.add('control_repeat_until', { CONDITION: b.bool(b.add('operator_or', {
			OPERAND1: b.bool(b.add('operator_gt', { OPERAND1: R(b.add('net_playerCount')), OPERAND2: b.num(1) })),
			OPERAND2: b.bool(b.add('operator_gt', { OPERAND1: R(b.add('sensing_timer')), OPERAND2: b.num(20) })) })) }),
		put('players', R(b.add('net_playerCount'))),
		put('name2', R(b.add('net_playerName', { N: b.num(2) }))),
		// online: give the direct link time to form, then report it and the ping
		b.add('control_wait', { DURATION: b.num(3) }),
		put('link2', R(b.add('net_link', { N: b.num(2) }))),
		put('pingok', R(b.add('operator_gt', { OPERAND1: R(b.add('net_ping', { N: b.num(2) })), OPERAND2: b.num(0) }))),
		// ten numbered messages; the PC counts them
		b.add('data_setvariableto', { VALUE: b.txt('0') }, { VARIABLE: ['cnt', 'vn'] }),
		b.add('control_repeat', { TIMES: b.num(10), SUBSTACK: b.sub(b.chain(
			b.add('data_changevariableby', { VALUE: b.num(1) }, { VARIABLE: ['cnt', 'vn'] }),
			b.add('net_send', { MSG: R(b.add('operator_join', { STRING1: b.txt('m'), STRING2: [3, [12, 'cnt', 'vn'], [10, '']] })), TO: b.txt('everyone') }))) }),
		b.add('net_send', { MSG: b.txt('hi from 3ds'), TO: b.txt('everyone') }),
		b.add('control_wait', { DURATION: b.num(4) }),
		put('y2', R(b.add('net_shared', { NAME: b.txt('y'), N: b.num(2) }))),
		b.add('net_find', {}, mode(netMode)),
		put('rooms', R(b.add('net_roomsFound'))),
		put('get', R(b.add('net_json', { PATH: b.txt('ok'), JSON: R(b.add('net_fetch', { URL: b.txt('http://127.0.0.1:47898/test.json') })) }))),
		put('status', R(b.add('net_status'))),
		b.add('n3ds_saveData', { VALUE: [3, [13, 'log', 'lg'], [10, '']], KEY: b.txt('result') }),
		b.add('looks_say', { MESSAGE: b.txt('net done') }));
	b.script(b.add('net_whenMessage'), put('msg', R(b.add('operator_join', { STRING1: R(b.add('net_message')), STRING2: R(b.add('operator_join', { STRING1: b.txt('/'), STRING2: R(b.add('net_sender')) })) }))));
	b.script(b.add('net_whenJoin'), put('join', R(b.add('net_lastPlayer'))));
	const project = { targets: [stage, A], monitors: [
		{ id: 'lg', mode: 'list', opcode: 'data_listcontents', params: { LIST: 'log' }, spriteName: null, value: [], width: 300, height: 200, x: 50, y: 260, visible: true },
	], extensions: ['net', 'n3ds'], meta: { semver: '3.0.0', vm: '0.2.0', agent: 'pb-tests' } };
	await writeSb3(path.join(__dirname, file), project, [bg, dot]);
}

// --- WAV helpers: a 16-bit PCM stereo tone and an IMA ADPCM mono tone (like Scratch library sounds)
function wavPcm (freq, secs, rate = 44100) {
	const n = Math.round(secs * rate), data = Buffer.alloc(n * 4);
	for (let i = 0; i < n; i++) { const v = Math.round(Math.sin(2 * Math.PI * freq * i / rate) * 12000); data.writeInt16LE(v, i * 4); data.writeInt16LE(v, i * 4 + 2); }
	const h = Buffer.alloc(44);
	h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16);
	h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 4, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34);
	h.write('data', 36); h.writeUInt32LE(data.length, 40);
	return Buffer.concat([h, data]);
}
function wavAdpcm (freq, secs, rate = 22050) {
	const STEP = [7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,337,371,408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,29794,32767];
	const IDX = [-1,-1,-1,-1,2,4,6,8];
	const block = 512, perBlock = (block - 4) * 2 + 1;
	const n = Math.round(secs * rate), blocks = Math.ceil(n / perBlock), out = Buffer.alloc(blocks * block);
	const sample = i => i < n ? Math.round(Math.sin(2 * Math.PI * freq * i / rate) * 12000) : 0;
	let idx = 0;
	for (let b = 0; b < blocks; b++) {
		const o = b * block, base = b * perBlock;
		let pred = sample(base);
		out.writeInt16LE(pred, o); out[o + 2] = idx; out[o + 3] = 0;
		for (let j = 0; j < perBlock - 1; j++) {
			const target = sample(base + 1 + j); let step = STEP[idx], diff = target - pred, code = 0;
			if (diff < 0) { code = 8; diff = -diff; }
			let delta = step >> 3;
			if (diff >= step) { code |= 4; diff -= step; delta += step; }
			if (diff >= step >> 1) { code |= 2; diff -= step >> 1; delta += step >> 1; }
			if (diff >= step >> 2) { code |= 1; delta += step >> 2; }
			pred += (code & 8) ? -delta : delta; pred = Math.max(-32768, Math.min(32767, pred));
			idx = Math.max(0, Math.min(88, idx + IDX[code & 7]));
			const byte = o + 4 + (j >> 1);
			if (j & 1) out[byte] |= code << 4; else out[byte] = code;
		}
	}
	const h = Buffer.alloc(60);
	h.write('RIFF', 0); h.writeUInt32LE(52 + out.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(20, 16);
	h.writeUInt16LE(0x11, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(Math.round(rate * block / perBlock), 28);
	h.writeUInt16LE(block, 32); h.writeUInt16LE(4, 34); h.writeUInt16LE(2, 36); h.writeUInt16LE(perBlock, 38);
	h.write('fact', 40); h.writeUInt32LE(4, 44); h.writeUInt32LE(n, 48);
	h.write('data', 52); h.writeUInt32LE(out.length, 56);
	return Buffer.concat([h, out]);
}
function soundAsset (name, buf, rate, samples) {
	const md5 = crypto.createHash('md5').update(buf).digest('hex');
	return { asset: { md5, data: buf, ext: 'wav' }, entry: { name, assetId: md5, dataFormat: 'wav', format: '', rate, sampleCount: samples, md5ext: md5 + '.wav' } };
}

// Classic: a normal 480 x 360 Scratch project (no stage size of its own) with sounds and music
async function classic () {
	nextId = 0;
	const bg = svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect width="480" height="360" fill="#fff4d6" stroke="#c33" stroke-width="8"/><rect width="40" height="40" fill="#e33"/><rect x="440" width="40" height="40" fill="#3a3"/><rect y="320" width="40" height="40" fill="#33e"/><rect x="440" y="320" width="40" height="40" fill="#222"/><text x="240" y="60" font-family="Sans Serif" font-size="28" text-anchor="middle" fill="#c33">classic 480x360</text></svg>');
	const spk = svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60" viewBox="0 0 60 60"><circle cx="30" cy="30" r="27" fill="#9b5de5" stroke="#4a2378" stroke-width="3"/><path d="M18 24h8l10-8v28l-10-8h-8z" fill="#fff"/></svg>');
	const tone = soundAsset('tone', wavPcm(440, 0.5), 44100, 22050);
	const beep = soundAsset('beep', wavAdpcm(880, 0.4), 22050, 8820);

	const stage = { isStage: true, name: 'Stage', variables: { t: ['times', ''] }, lists: {}, broadcasts: {},
		blocks: {}, comments: { c2: { blockId: null, x: 0, y: 0, width: 300, height: 200, minimized: false, text: 'Pocket Blocks 3DS settings\n' + JSON.stringify({ title: 'PB Test Classic', classicMirror: true }) } },
		currentCostume: 0, costumes: [costume('paper', bg, 240, 180)], sounds: [], volume: 100, layerOrder: 0, tempo: 60 };
	const sp = sprite('Speaker', [costume('spk', spk, 30, 30)], { x: 0, y: 0, layerOrder: 1, sounds: [tone.entry, beep.entry] });
	const b = S(sp.blocks);
	const R = k => [3, k, [10, '']];
	const tenth = () => R(b.add('operator_divide', { NUM1: R(b.add('operator_round', { NUM: R(b.add('operator_multiply', { NUM1: R(b.add('sensing_timer')), NUM2: b.num(10) })) })), NUM2: b.num(10) }));
	const add = (label) => b.add('data_setvariableto', { VALUE: R(b.add('operator_join', { STRING1: [3, [12, 'times', 't'], [10, '']], STRING2: R(b.add('operator_join', { STRING1: b.txt(label + '='), STRING2: R(b.add('operator_join', { STRING1: tenth(), STRING2: b.txt(' ') })) })) })) }, { VARIABLE: ['times', 't'] });
	const reset = () => b.add('sensing_resettimer');
	const sndMenu = name => b.menu('sound_sounds_menu', 'SOUND_MENU', name);
	b.script(b.add('event_whenflagclicked'),
		b.add('data_setvariableto', { VALUE: b.txt('') }, { VARIABLE: ['times', 't'] }),
		b.add('control_wait', { DURATION: b.num(0.5) }),
		reset(), b.add('sound_playuntildone', { SOUND_MENU: sndMenu('tone') }), add('pcm'),
		reset(), b.add('sound_playuntildone', { SOUND_MENU: sndMenu('beep') }), add('adpcm'),
		reset(), b.add('music_playNoteForBeats', { NOTE: b.menu('note', 'NOTE', '60'), BEATS: b.num(1) }), add('note'),
		reset(), b.add('music_playDrumForBeats', { DRUM: b.menu('music_menu_DRUM', 'DRUM', '1'), BEATS: b.num(0.5) }), add('drum'),
		reset(), b.add('music_setTempo', { TEMPO: b.num(120) }), b.add('music_restForBeats', { BEATS: b.num(1) }), add('rest120'),
		b.add('looks_say', { MESSAGE: [3, [12, 'times', 't'], [10, '']] }),
		b.add('n3ds_saveData', { VALUE: [3, [12, 'times', 't'], [10, '']], KEY: b.txt('result') }));
	// a second sprite glides to every corner to show the classic scaling
	const dot = sprite('Dot', [costume('spk', spk, 30, 30)], { x: -240, y: 180, size: 50, layerOrder: 2 });
	const d = S(dot.blocks);
	d.script(d.add('event_whenflagclicked'), d.add('control_forever', { SUBSTACK: d.sub(d.chain(
		d.add('motion_glidesecstoxy', { SECS: d.num(0.6), X: d.num(240), Y: d.num(180) }),
		d.add('motion_glidesecstoxy', { SECS: d.num(0.6), X: d.num(240), Y: d.num(-180) }),
		d.add('motion_glidesecstoxy', { SECS: d.num(0.6), X: d.num(-240), Y: d.num(-180) }),
		d.add('motion_glidesecstoxy', { SECS: d.num(0.6), X: d.num(-240), Y: d.num(180) }))) }));
	const project = { targets: [stage, sp, dot], monitors: [
		{ id: 't', mode: 'default', opcode: 'data_variable', params: { VARIABLE: 'times' }, spriteName: null, value: '', width: 0, height: 0, x: 5, y: 300, visible: true },
	], extensions: ['music', 'n3ds'], meta: { semver: '3.0.0', vm: '0.2.0', agent: 'pb-tests' } };
	await writeSb3(path.join(__dirname, 'classic.sb3'), project, [bg, spk, tone.asset, beep.asset]);
}

// The virtual 3DS (editor self-test): every sensor copied into a variable shown as a monitor, sprites at three
// 3D depths on the top screen, a clickable sprite on the touch screen.
async function v3ds () {
	nextId = 0;
	const bg = svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="480" viewBox="0 0 400 480"><rect width="400" height="240" fill="#bfe3ff"/><rect y="170" width="400" height="70" fill="#7cc46a"/><rect y="240" width="400" height="240" fill="#fff6d8"/></svg>');
	const star = svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80" viewBox="0 0 80 80"><polygon points="40,4 50,30 78,30 55,47 64,75 40,58 16,75 25,47 2,30 30,30" fill="#ffcc22" stroke="#a66b00" stroke-width="3"/></svg>');
	const hole = svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="90" height="90" viewBox="0 0 90 90"><circle cx="45" cy="45" r="42" fill="#3355aa" stroke="#112255" stroke-width="4"/><circle cx="45" cy="45" r="22" fill="#112255"/></svg>');
	const tree = svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="60" height="90" viewBox="0 0 60 90"><rect x="24" y="55" width="12" height="35" fill="#7a4a20"/><polygon points="30,0 60,62 0,62" fill="#1f8a3a"/></svg>');
	const btn = svgAsset('<svg xmlns="http://www.w3.org/2000/svg" width="90" height="50" viewBox="0 0 90 50"><rect x="2" y="2" width="86" height="46" rx="12" fill="#e5383b" stroke="#80181a" stroke-width="3"/><text x="45" y="32" font-family="Sans Serif" font-size="18" text-anchor="middle" fill="#fff">TAP</text></svg>');
	const names = ['tiltLR', 'tiltFB', 'pitch', 'roll', 'yaw', 'accel', 'A', 'up', 'pad', 'cstick', 'touch', 'slider', 'shakes', 'spaces', 'clicks'];
	const variables = {};
	names.forEach(n => { variables['v_' + n] = [n, 0]; });
	const stage = { isStage: true, name: 'Stage', variables, lists: {}, broadcasts: {}, blocks: {},
		comments: dualConfig({ title: 'PB Test Virtual 3DS' }), currentCostume: 0,
		costumes: [costume('field', bg, 200, 240)], sounds: [], volume: 100, layerOrder: 0, tempo: 60 };
	const s = S(stage.blocks);
	const set = (n, valueInput) => s.add('data_setvariableto', { VALUE: valueInput }, { VARIABLE: [n, 'v_' + n] });
	const rep = (opcode, fields = {}, inputs = {}) => [3, s.add(opcode, inputs, fields), [10, '']];
	const join = (...parts) => parts.reduce((a, b) => [3, s.add('operator_join', { STRING1: a, STRING2: b }), [10, '']]);
	s.script(s.add('event_whenflagclicked'), s.add('control_forever', { SUBSTACK: s.sub(s.chain(
		set('tiltLR', rep('n3ds_tilt', { DIR: ['left/right', null] })),
		set('tiltFB', rep('n3ds_tilt', { DIR: ['forward/back', null] })),
		set('pitch', rep('n3ds_gyro', { AXIS: ['pitch', null] })),
		set('roll', rep('n3ds_gyro', { AXIS: ['roll', null] })),
		set('yaw', rep('n3ds_gyro', { AXIS: ['yaw', null] })),
		set('accel', join(rep('n3ds_accel', { AXIS: ['x', null] }), s.txt(' '), rep('n3ds_accel', { AXIS: ['y', null] }), s.txt(' '), rep('n3ds_accel', { AXIS: ['z', null] }))),
		set('A', rep('n3ds_buttonPressed', {}, { BUTTON: s.menu('n3ds_menu_buttons', 'buttons', 'A') })),
		set('up', rep('n3ds_buttonPressed', {}, { BUTTON: s.menu('n3ds_menu_buttons', 'buttons', 'up') })),
		set('pad', join(rep('n3ds_circlePad', { AXIS: ['x', null] }), s.txt(','), rep('n3ds_circlePad', { AXIS: ['y', null] }))),
		set('cstick', join(rep('n3ds_cStick', { AXIS: ['x', null] }), s.txt(','), rep('n3ds_cStick', { AXIS: ['y', null] }))),
		set('touch', join(rep('n3ds_isTouching'), s.txt(' '), rep('n3ds_touchX'), s.txt(','), rep('n3ds_touchY'))),
		set('slider', rep('n3ds_slider3D')),
	)) }));
	s.script(s.add('n3ds_whenShaken'), s.add('data_changevariableby', { VALUE: s.num(1) }, { VARIABLE: ['shakes', 'v_shakes'] }));
	s.script(s.add('event_whenkeypressed', {}, { KEY_OPTION: ['space', null] }), s.add('data_changevariableby', { VALUE: s.num(1) }, { VARIABLE: ['spaces', 'v_spaces'] }));
	const depth = d => ({ extensionStorage: { n3ds: { depth: d } } });
	const starS = sprite('Star', [costume('star', star, 40, 40)], { x: -110, y: 130, layerOrder: 3, ...depth(28) });
	const holeS = sprite('Hole', [costume('hole', hole, 45, 45)], { x: 110, y: 120, layerOrder: 1, ...depth(-24) });
	const treeS = sprite('Tree', [costume('tree', tree, 30, 45)], { x: 0, y: 110, layerOrder: 2, ...depth(10) });
	const tapS = sprite('Tap', [costume('tap', btn, 45, 25)], { x: 0, y: -150, layerOrder: 4 });
	const t = S(tapS.blocks);
	t.script(t.add('event_whenthisspriteclicked'), t.add('data_changevariableby', { VALUE: t.num(1) }, { VARIABLE: ['clicks', 'v_clicks'] }));
	const monitors = names.map((n, i) => ({ id: 'v_' + n, mode: 'default', opcode: 'data_variable', params: { VARIABLE: n }, spriteName: null,
		value: 0, width: 0, height: 0, x: i < 8 ? 4 : 206, y: i < 8 ? 4 + i * 21 : 4 + (i - 8) * 21, visible: i < 15 }));
	// a few on the touch screen too
	monitors.push({ id: 'v_clicks2', mode: 'large', opcode: 'data_variable', params: { VARIABLE: 'clicks' }, spriteName: null, value: 0, width: 0, height: 0, x: 50, y: 250, visible: true });
	const project = { targets: [stage, holeS, treeS, starS, tapS], monitors: monitors.filter(m => m.id !== 'v_clicks2'), extensions: ['n3ds'],
		meta: { semver: '3.0.0', vm: '0.2.0', agent: 'pb-tests' } };
	await writeSb3(path.join(__dirname, 'v3ds.sb3'), project, [bg, star, hole, tree, btn]);
}

basic().then(classic).then(v3ds).then(() => pentest()).then(() => pentest(true)).then(penlayers).then(pentouch).then(logic).then(() => nettest()).then(() => nettest('wifi', 'nettest_wifi.sb3')).catch(e => { console.error(e); process.exit(1); });
