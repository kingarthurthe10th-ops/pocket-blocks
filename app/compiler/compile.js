// Compiles a Scratch 3 project (project.json + assets) into the 3DS player's format:
//   romfs/project.bin  (bytecode, targets, variables...)
//   romfs/t/N.bin      costume textures (3DS tiled RGBA8), romfs/m/N.bin CPU copies for collisions
//   romfs/s/N.bin      sounds (PCM16 mono)
// All asset files are u32 size + zlib data.
'use strict';
const zlib = require('zlib');
const { OPS, NATIVES, HATS, VAL } = require('./ops');
const assets = require('./assets');

const OP = {}; OPS.forEach((o, i) => { OP[o[0]] = { code: i, args: o.slice(1) }; });
const NATIVE = {}; NATIVES.forEach((n, i) => { NATIVE[n[0]] = { id: i, rep: n[1] === 'R', args: n[2] }; });
const HAT = {}; HATS.forEach((h, i) => { HAT[h] = i; });

const FLAGS = { CLASSIC: 1, FPS60: 2, TURBO: 4, CLASSIC_MIRROR: 8, NO_P2P: 32 };

// Which hats restart a running script (as in scratch-vm)
const RESTART = { FLAG: 1, KEY: 0, CLICKED: 1, BACKDROP: 0, GREATER: 0, BROADCAST: 1, CLONE_START: 0, BUTTON: 0, SHAKEN: 0, NET_MESSAGE: 0, NET_JOIN: 0, NET_LEAVE: 0 };

const DEFAULT_KEYMAP = {
	'space': ['A'], 'up arrow': ['up'], 'down arrow': ['down'], 'left arrow': ['left'], 'right arrow': ['right'],
	'w': ['up'], 'a': ['left'], 's': ['down'], 'd': ['right'],
	'enter': ['START'], 'z': ['B'], 'x': ['A'], 'c': ['Y'], 'shift': ['R'], 'q': ['L'], 'e': ['R'], 'f': ['X'], 'r': ['Y'],
};
const BUTTON_BITS = {
	A: 1 << 0, B: 1 << 1, SELECT: 1 << 2, START: 1 << 3, DRIGHT: 1 << 4, DLEFT: 1 << 5, DUP: 1 << 6, DDOWN: 1 << 7,
	R: 1 << 8, L: 1 << 9, X: 1 << 10, Y: 1 << 11, ZL: 1 << 14, ZR: 1 << 15,
	CSTICK_RIGHT: 1 << 24, CSTICK_LEFT: 1 << 25, CSTICK_UP: 1 << 26, CSTICK_DOWN: 1 << 27,
	CPAD_RIGHT: 1 << 28, CPAD_LEFT: 1 << 29, CPAD_UP: 1 << 30, CPAD_DOWN: (1 << 31) >>> 0,
};
function buttonMask(name) {
	const B = BUTTON_BITS;
	switch (String(name).toLowerCase()) {
	case 'a': return B.A; case 'b': return B.B; case 'x': return B.X; case 'y': return B.Y;
	case 'l': return B.L; case 'r': return B.R; case 'zl': return B.ZL; case 'zr': return B.ZR;
	case 'start': return B.START; case 'select': return B.SELECT;
	case 'up': return (B.DUP | B.CPAD_UP) >>> 0; case 'down': return (B.DDOWN | B.CPAD_DOWN) >>> 0;
	case 'left': return (B.DLEFT | B.CPAD_LEFT) >>> 0; case 'right': return (B.DRIGHT | B.CPAD_RIGHT) >>> 0;
	case 'd-pad up': return B.DUP; case 'd-pad down': return B.DDOWN; case 'd-pad left': return B.DLEFT; case 'd-pad right': return B.DRIGHT;
	case 'circle pad up': return B.CPAD_UP; case 'circle pad down': return B.CPAD_DOWN; case 'circle pad left': return B.CPAD_LEFT; case 'circle pad right': return B.CPAD_RIGHT;
	case 'c-stick up': return B.CSTICK_UP; case 'c-stick down': return B.CSTICK_DOWN; case 'c-stick left': return B.CSTICK_LEFT; case 'c-stick right': return B.CSTICK_RIGHT;
	case 'any': return (0xFFFFFFFF & ~(1 << 20)) >>> 0;
	}
	return 0;
}

// ---------------------------------------------------------------- byte writer
class W {
	constructor () { this.buf = Buffer.alloc(1 << 16); this.n = 0; }
	ensure (k) { if (this.n + k > this.buf.length) { const b = Buffer.alloc(Math.max(this.buf.length * 2, this.n + k)); this.buf.copy(b, 0, 0, this.n); this.buf = b; } }
	u8 (v) { this.ensure(1); this.buf.writeUInt8(v & 255, this.n); this.n += 1; }
	u16 (v) { this.ensure(2); this.buf.writeUInt16LE(v & 0xFFFF, this.n); this.n += 2; }
	u32 (v) { this.ensure(4); this.buf.writeUInt32LE(v >>> 0, this.n); this.n += 4; }
	i32 (v) { this.ensure(4); this.buf.writeInt32LE(v | 0, this.n); this.n += 4; }
	f32 (v) { this.ensure(4); this.buf.writeFloatLE(v, this.n); this.n += 4; }
	f64 (v) { this.ensure(8); this.buf.writeDoubleLE(v, this.n); this.n += 8; }
	bytes (b) { this.ensure(b.length); Buffer.from(b).copy(this.buf, this.n); this.n += b.length; }
	patch32 (at, v) { this.buf.writeUInt32LE(v >>> 0, at); }
	out () { return this.buf.subarray(0, this.n); }
}

function canonicalNumber (s) {
	if (typeof s === 'number') return Number.isFinite(s) ? s : null;
	if (typeof s !== 'string' || s === '') return null;
	const n = Number(s);
	if (!Number.isFinite(n)) return null;
	return String(n) === s ? n : null;
}

// ---------------------------------------------------------------- compiler
class Compiler {
	constructor (project, settings) {
		this.p = project;
		this.settings = settings;
		this.strs = []; this.strIndex = new Map();
		this.code = new W();
		this.procs = [];
		this.broadcasts = []; this.bcIndex = new Map();
		this.warnings = new Set();
		this.str('');
	}
	str (s) {
		s = String(s);
		if (this.strIndex.has(s)) return this.strIndex.get(s);
		const i = this.strs.length; this.strs.push(s); this.strIndex.set(s, i); return i;
	}
	broadcast (name) {
		const k = String(name).toLowerCase();
		if (this.bcIndex.has(k)) return this.bcIndex.get(k);
		const i = this.broadcasts.length; this.broadcasts.push(String(name)); this.bcIndex.set(k, i); return i;
	}
	warn (s) { this.warnings.add(s); }

	// --- emit
	op (name, ...args) {
		const o = OP[name];
		if (!o) throw new Error('unknown op ' + name);
		this.code.u8(o.code);
		o.args.forEach((kind, i) => {
			const v = args[i];
			if (kind === 'f64') this.code.f64(v); else if (kind === 'u32') this.code.u32(v);
			else if (kind === 'u16') this.code.u16(v); else this.code.u8(v);
		});
	}
	here () { return this.code.n; }
	jump (name) { this.op(name, 0); return this.code.n - 4; }       // returns patch position
	patch (at, target = this.here()) { this.code.patch32(at, target); }
	pushValue (v) {
		if (typeof v === 'boolean') { this.op('PUSH_BOOL', v ? 1 : 0); return; }
		const n = canonicalNumber(v);
		if (n !== null) this.op('PUSH_NUM', n); else this.op('PUSH_STR', this.str(v === null || v === undefined ? '' : v));
	}

	// --- targets
	setup () {
		const targets = this.p.targets;
		this.stage = targets.find(t => t.isStage);
		this.globalVars = []; this.globalVarById = new Map(); this.globalVarByName = new Map();
		this.globalLists = []; this.globalListById = new Map(); this.globalListByName = new Map();
		for (const [id, v] of Object.entries(this.stage.variables || {})) this.addVar(this.globalVars, this.globalVarById, this.globalVarByName, id, v[0], v[1]);
		for (const [id, l] of Object.entries(this.stage.lists || {})) this.addVar(this.globalLists, this.globalListById, this.globalListByName, id, l[0], l[1]);
		for (const t of targets) for (const name of Object.values(t.broadcasts || {})) this.broadcast(name);
		this.tinfo = targets.map(t => {
			const info = { t, vars: [], varById: new Map(), varByName: new Map(), lists: [], listById: new Map(), listByName: new Map(), procs: new Map(), scripts: [] };
			if (!t.isStage) {
				for (const [id, v] of Object.entries(t.variables || {})) this.addVar(info.vars, info.varById, info.varByName, id, v[0], v[1]);
				for (const [id, l] of Object.entries(t.lists || {})) this.addVar(info.lists, info.listById, info.listByName, id, l[0], l[1]);
			}
			return info;
		});
	}
	addVar (arr, byId, byName, id, name, value) {
		const i = arr.length;
		arr.push({ name, value });
		byId.set(id, i);
		if (!byName.has(name)) byName.set(name, i);
		return i;
	}
	varRef (field, isList) {
		const name = field[0], id = field[1];
		const ti = this.cur;
		const [arr, byId, byName, garr, gById, gByName] = isList
			? [ti.lists, ti.listById, ti.listByName, this.globalLists, this.globalListById, this.globalListByName]
			: [ti.vars, ti.varById, ti.varByName, this.globalVars, this.globalVarById, this.globalVarByName];
		if (!ti.t.isStage) {
			if (id && byId.has(id)) return byId.get(id);
			if (id && gById.has(id)) return 0x8000 | gById.get(id);
			if (byName.has(name)) return byName.get(name);
			if (gByName.has(name)) return 0x8000 | gByName.get(name);
			return this.addVar(arr, byId, byName, id || ('auto_' + name), name, isList ? [] : 0);
		}
		if (id && gById.has(id)) return 0x8000 | gById.get(id);
		if (gByName.has(name)) return 0x8000 | gByName.get(name);
		return 0x8000 | this.addVar(garr, gById, gByName, id || ('auto_' + name), name, isList ? [] : 0);
	}

	// --- blocks
	block (id) { return this.cur.t.blocks[id]; }
	inputOf (b, name) {
		const inp = b.inputs && b.inputs[name];
		if (!inp) return null;
		return inp[1] !== null && inp[1] !== undefined ? inp[1] : (inp[2] !== undefined ? inp[2] : null);
	}
	fieldOf (b, name) {
		const f = b.fields && b.fields[name];
		return f ? f[0] : undefined;
	}
	// pushes the value of an input
	expr (b, name, boolInput = false) {
		const v = this.inputOf(b, name);
		if (v === null || v === undefined) { if (boolInput) this.op('PUSH_BOOL', 0); else this.op('PUSH_STR', 0); return; }
		this.value(v, boolInput);
	}
	value (v, boolInput) {
		if (Array.isArray(v)) {
			switch (v[0]) {
			case 4: case 5: case 6: case 7: case 8: case 9: case 10: this.pushValue(v[1]); return;
			case 11: this.pushValue(v[1]); return;   // broadcast name
			case 12: this.op('GETVAR', this.varRef([v[1], v[2]], false)); return;
			case 13: this.op('LIST_CONTENTS', this.varRef([v[1], v[2]], true)); return;
			}
			this.op('PUSH_STR', 0); return;
		}
		const blk = this.block(v);
		if (!blk) { if (boolInput) this.op('PUSH_BOOL', 0); else this.op('PUSH_STR', 0); return; }
		this.reporter(blk);
	}
	reporter (b) {
		const op = b.opcode;
		switch (op) {
		case 'math_number': case 'math_whole_number': case 'math_positive_number': case 'math_integer': case 'math_angle':
			this.pushValue(this.fieldOf(b, 'NUM')); return;
		case 'text': this.pushValue(this.fieldOf(b, 'TEXT')); return;
		case 'colour_picker': this.pushValue(this.fieldOf(b, 'COLOUR')); return;
		case 'event_broadcast_menu': this.pushValue(this.fieldOf(b, 'BROADCAST_OPTION')); return;
		case 'data_variable': this.op('GETVAR', this.varRef(b.fields.VARIABLE, false)); return;
		case 'data_listcontents': this.op('LIST_CONTENTS', this.varRef(b.fields.LIST, true)); return;
		case 'data_itemoflist': this.expr(b, 'INDEX'); this.op('LIST_ITEM', this.varRef(b.fields.LIST, true)); return;
		case 'data_itemnumoflist': this.expr(b, 'ITEM'); this.op('LIST_INDEXOF', this.varRef(b.fields.LIST, true)); return;
		case 'data_lengthoflist': this.op('LIST_LEN', this.varRef(b.fields.LIST, true)); return;
		case 'data_listcontainsitem': this.expr(b, 'ITEM'); this.op('LIST_CONTAINS', this.varRef(b.fields.LIST, true)); return;
		case 'operator_add': this.expr(b, 'NUM1'); this.expr(b, 'NUM2'); this.op('ADD'); return;
		case 'operator_subtract': this.expr(b, 'NUM1'); this.expr(b, 'NUM2'); this.op('SUB'); return;
		case 'operator_multiply': this.expr(b, 'NUM1'); this.expr(b, 'NUM2'); this.op('MUL'); return;
		case 'operator_divide': this.expr(b, 'NUM1'); this.expr(b, 'NUM2'); this.op('DIV'); return;
		case 'operator_mod': this.expr(b, 'NUM1'); this.expr(b, 'NUM2'); this.op('MOD'); return;
		case 'operator_lt': this.expr(b, 'OPERAND1'); this.expr(b, 'OPERAND2'); this.op('LT'); return;
		case 'operator_gt': this.expr(b, 'OPERAND1'); this.expr(b, 'OPERAND2'); this.op('GT'); return;
		case 'operator_equals': this.expr(b, 'OPERAND1'); this.expr(b, 'OPERAND2'); this.op('EQ'); return;
		case 'operator_and': this.expr(b, 'OPERAND1', true); this.expr(b, 'OPERAND2', true); this.op('AND'); return;
		case 'operator_or': this.expr(b, 'OPERAND1', true); this.expr(b, 'OPERAND2', true); this.op('OR'); return;
		case 'operator_not': this.expr(b, 'OPERAND', true); this.op('NOT'); return;
		case 'operator_join': this.expr(b, 'STRING1'); this.expr(b, 'STRING2'); this.op('JOIN'); return;
		case 'procedures_call':
			if (this.callProc(b)) this.op('PUSHRET'); else this.op('PUSH_STR', 0);
			return;
		case 'argument_reporter_string_number': case 'argument_reporter_boolean': {
			const name = this.fieldOf(b, 'VALUE');
			const idx = this.procArgs ? this.procArgs.indexOf(name) : -1;
			if (idx >= 0) this.op('GETARG', idx);
			else if (op === 'argument_reporter_boolean') this.op('PUSH_BOOL', 0);
			else this.op('PUSH_NUM', 0);
			return;
		}
		}
		if (NATIVE[op]) { this.native(b, NATIVE[op]); return; }
		// a menu shadow: its one field's value
		if (b.shadow || /_menu$|menu$/.test(op)) {
			const fields = Object.values(b.fields || {});
			if (fields.length) { this.pushValue(fields[0][0]); return; }
		}
		this.warn(op);
		this.op('PUSH_STR', 0);
	}
	native (b, nat) {
		for (const a of nat.args) {
			if (a.startsWith('F:')) {
				const f = this.fieldOf(b, a.slice(2));
				if (f === undefined) this.expr(b, a.slice(2)); else this.pushValue(f);
			} else if (b.inputs && b.inputs[a] !== undefined) this.expr(b, a);
			else if (b.fields && b.fields[a] !== undefined) this.pushValue(this.fieldOf(b, a));
			else this.op('PUSH_STR', 0);
		}
		this.op(nat.rep ? 'NATIVE_R' : 'NATIVE_C', nat.id, nat.args.length);
	}

	stack (id) {
		while (id) {
			const b = this.block(id);
			if (!b) break;
			this.statement(b);
			id = b.next;
		}
	}
	substack (b, name) {
		const v = b.inputs && b.inputs[name];
		const id = v ? v[1] : null;
		if (typeof id === 'string') this.stack(id);
	}
	statement (b) {
		const op = b.opcode;
		switch (op) {
		case 'control_forever': {
			const top = this.here();
			this.substack(b, 'SUBSTACK');
			this.op('LOOPYIELD'); this.op('JMP', top);
			return;
		}
		case 'control_repeat': {
			this.expr(b, 'TIMES'); this.op('REPEAT_INIT');
			const top = this.here();
			const ex = this.jumpOp('REPEAT_TEST');
			this.substack(b, 'SUBSTACK');
			this.op('LOOPYIELD'); this.op('JMP', top);
			this.patch(ex);
			return;
		}
		case 'control_repeat_until': case 'control_while': {
			const top = this.here();
			this.expr(b, 'CONDITION', true);
			const ex = this.jump(op === 'control_while' ? 'JF' : 'JT');
			this.substack(b, 'SUBSTACK');
			this.op('LOOPYIELD'); this.op('JMP', top);
			this.patch(ex);
			return;
		}
		case 'control_for_each': {
			this.expr(b, 'VALUE'); this.op('FOREACH_INIT');
			const top = this.here();
			const vref = this.varRef(b.fields.VARIABLE, false);
			this.code.u8(OP.FOREACH_TEST.code); this.code.u16(vref); const ex = this.here(); this.code.u32(0);
			this.substack(b, 'SUBSTACK');
			this.op('LOOPYIELD'); this.op('JMP', top);
			this.patch(ex);
			return;
		}
		case 'control_if': {
			this.expr(b, 'CONDITION', true);
			const j = this.jump('JF');
			this.substack(b, 'SUBSTACK');
			this.patch(j);
			return;
		}
		case 'control_if_else': {
			this.expr(b, 'CONDITION', true);
			const j = this.jump('JF');
			this.substack(b, 'SUBSTACK');
			const e = this.jump('JMP');
			this.patch(j);
			this.substack(b, 'SUBSTACK2');
			this.patch(e);
			return;
		}
		case 'control_wait_until': {
			const top = this.here();
			this.expr(b, 'CONDITION', true);
			const ex = this.jump('JT');
			this.op('LOOPYIELD'); this.op('JMP', top);
			this.patch(ex);
			return;
		}
		case 'control_all_at_once': this.substack(b, 'SUBSTACK'); return;
		case 'control_stop': {
			const o = this.fieldOf(b, 'STOP_OPTION');
			if (o === 'this script') { this.op('STOP_SCRIPT'); return; }
			break;   // native
		}
		case 'data_setvariableto': this.expr(b, 'VALUE'); this.op('SETVAR', this.varRef(b.fields.VARIABLE, false)); return;
		case 'data_changevariableby': this.expr(b, 'VALUE'); this.op('CHANGEVAR', this.varRef(b.fields.VARIABLE, false)); return;
		case 'data_showvariable': this.op('VAR_SHOW', this.varRef(b.fields.VARIABLE, false)); return;
		case 'data_hidevariable': this.op('VAR_HIDE', this.varRef(b.fields.VARIABLE, false)); return;
		case 'data_addtolist': this.expr(b, 'ITEM'); this.op('LIST_ADD', this.varRef(b.fields.LIST, true)); return;
		case 'data_deleteoflist': this.expr(b, 'INDEX'); this.op('LIST_DEL', this.varRef(b.fields.LIST, true)); return;
		case 'data_deletealloflist': this.op('LIST_DELALL', this.varRef(b.fields.LIST, true)); return;
		case 'data_insertatlist': this.expr(b, 'ITEM'); this.expr(b, 'INDEX'); this.op('LIST_INSERT', this.varRef(b.fields.LIST, true)); return;
		case 'data_replaceitemoflist': this.expr(b, 'INDEX'); this.expr(b, 'ITEM'); this.op('LIST_REPLACE', this.varRef(b.fields.LIST, true)); return;
		case 'data_showlist': this.op('LIST_SHOW', this.varRef(b.fields.LIST, true)); return;
		case 'data_hidelist': this.op('LIST_HIDE', this.varRef(b.fields.LIST, true)); return;
		case 'procedures_call': this.callProc(b); return;
		case 'procedures_return': this.expr(b, 'VALUE'); this.op('RETV'); return;
		}
		if (NATIVE[op]) {
			const nat = NATIVE[op];
			this.native(b, nat);
			if (nat.rep) this.op('POP');
			return;
		}
		if (op.startsWith('procedures_') || b.shadow) return;
		this.warn(op);
	}
	// pushes the arguments and calls; false if the block has no definition (then nothing happens)
	callProc (b) {
		const m = b.mutation || {};
		const proc = this.cur.procs.get(m.proccode);
		let ids = [];
		try { ids = JSON.parse(m.argumentids || '[]'); } catch (e) { ids = []; }
		if (!proc) return false;
		ids.forEach((aid, i) => {
			if (b.inputs && b.inputs[aid]) this.expr(b, aid, proc.bools[i]);
			else if (proc.bools[i]) this.op('PUSH_BOOL', 0);
			else this.op('PUSH_STR', 0);
		});
		this.op('CALL', proc.index, ids.length);
		return true;
	}
	jumpOp (name) { this.code.u8(OP[name].code); const at = this.here(); this.code.u32(0); return at; }

	// --- scripts
	collectProcs (ti) {
		for (const [id, b] of Object.entries(ti.t.blocks || {})) {
			if (!b || Array.isArray(b) || (b.opcode !== 'procedures_definition' && b.opcode !== 'procedures_definition_return')) continue;
			const protoId = this.inputOf(b, 'custom_block');
			const proto = typeof protoId === 'string' ? ti.t.blocks[protoId] : null;
			if (!proto || !proto.mutation) continue;
			const m = proto.mutation;
			if (ti.procs.has(m.proccode)) continue;
			let names = [], ids = [];
			try { names = JSON.parse(m.argumentnames || '[]'); ids = JSON.parse(m.argumentids || '[]'); } catch (e) { /* */ }
			// boolean args: their reporter shadows in the prototype
			const bools = ids.map(aid => {
				const inp = proto.inputs && proto.inputs[aid];
				const sh = inp && typeof inp[1] === 'string' ? ti.t.blocks[inp[1]] : null;
				return !!(sh && sh.opcode === 'argument_reporter_boolean');
			});
			const index = this.procs.length;
			this.procs.push({ code: 0, nargs: ids.length, warp: m.warp === 'true' || m.warp === true });
			ti.procs.set(m.proccode, { index, names, bools, defId: id });
		}
	}
	compileTarget (ti) {
		this.cur = ti;
		this.collectProcs(ti);
		for (const proc of ti.procs.values()) {
			this.procs[proc.index].code = this.here();
			this.procArgs = proc.names;
			const def = ti.t.blocks[proc.defId];
			this.stack(def.next);
			this.op('RET');
			this.procArgs = null;
		}
		for (const [id, b] of Object.entries(ti.t.blocks || {})) {
			if (!b || Array.isArray(b) || !b.topLevel) continue;
			const hat = this.hatOf(b);
			if (!hat) continue;
			const script = { hat: HAT[hat.kind], restart: RESTART[hat.kind] ? 1 : 0, param: hat.param || 0, code: 0, cond: 0xFFFFFFFF };
			if (hat.kind === 'GREATER') {
				script.cond = this.here();
				this.expr(b, 'VALUE');
				this.op('HALT');
			}
			script.code = this.here();
			this.stack(b.next);
			this.op('HALT');
			ti.scripts.push(script);
		}
	}
	hatOf (b) {
		const f = n => this.fieldOf(b, n);
		switch (b.opcode) {
		case 'event_whenflagclicked': return { kind: 'FLAG' };
		case 'event_whenkeypressed': return { kind: 'KEY', param: this.str(f('KEY_OPTION')) };
		case 'event_whenthisspriteclicked': case 'event_whenstageclicked': return { kind: 'CLICKED' };
		case 'event_whenbackdropswitchesto': return { kind: 'BACKDROP', param: this.str(f('BACKDROP')) };
		case 'event_whengreaterthan': return { kind: 'GREATER', param: this.str(String(f('WHENGREATERTHANMENU') || 'TIMER').toLowerCase()) };
		case 'event_whenbroadcastreceived': return { kind: 'BROADCAST', param: this.broadcast(f('BROADCAST_OPTION')) };
		case 'control_start_as_clone': return { kind: 'CLONE_START' };
		case 'n3ds_whenButton': {
			let btn = f('BUTTON');
			if (btn === undefined) { const v = this.inputOf(b, 'BUTTON'); const sh = typeof v === 'string' ? this.block(v) : null; btn = sh ? Object.values(sh.fields || {})[0][0] : 'A'; }
			return { kind: 'BUTTON', param: buttonMask(btn) };
		}
		case 'n3ds_whenShaken': return { kind: 'SHAKEN' };
		case 'net_whenMessage': return { kind: 'NET_MESSAGE' };
		case 'net_whenJoin': return { kind: 'NET_JOIN' };
		case 'net_whenLeave': return { kind: 'NET_LEAVE' };
		}
		return null;
	}
}

// ---------------------------------------------------------------- textures
function nextPow2 (v) { let p = 8; while (p < v) p <<= 1; return p; }

// Spreads colour into fully transparent pixels so linear filtering doesn't darken edges.
function bleed (rgba, w, h) {
	const out = Buffer.from(rgba);
	const done = new Uint8Array(w * h);
	for (let i = 0; i < w * h; i++) done[i] = rgba[i * 4 + 3] > 0 ? 1 : 0;
	for (let pass = 0; pass < 2; pass++) {
		const next = done.slice();
		for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
			const i = y * w + x;
			if (done[i]) continue;
			let r = 0, g = 0, b = 0, n = 0;
			for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
				const xx = x + dx, yy = y + dy;
				if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
				const j = yy * w + xx;
				if (!done[j]) continue;
				r += out[j * 4]; g += out[j * 4 + 1]; b += out[j * 4 + 2]; n++;
			}
			if (n) { out[i * 4] = r / n; out[i * 4 + 1] = g / n; out[i * 4 + 2] = b / n; next[i] = 1; }
		}
		done.set(next);
	}
	return out;
}

function morton (x, y) {
	return (x & 1) | ((y & 1) << 1) | ((x & 2) << 1) | ((y & 2) << 2) | ((x & 4) << 2) | ((y & 4) << 3);
}
function makeTexture (rgba, w, h) {
	const tw = nextPow2(w), th = nextPow2(h);
	const data = Buffer.alloc(8 + tw * th * 4);
	data.writeUInt16LE(tw, 0); data.writeUInt16LE(th, 2); data.writeUInt16LE(w, 4); data.writeUInt16LE(h, 6);
	const src = bleed(rgba, w, h);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const s = (y * w + x) * 4;
			const o = 8 + (((y >> 3) * (tw >> 3) + (x >> 3)) * 64 + morton(x, y)) * 4;
			// GPU_RGBA8 is 0xRRGGBBAA little-endian: bytes A B G R
			data[o] = src[s + 3]; data[o + 1] = src[s + 2]; data[o + 2] = src[s + 1]; data[o + 3] = src[s];
		}
	}
	return data;
}
function resize (rgba, w, h, nw, nh) {
	// box filter / bilinear-ish downscale (area average)
	const out = Buffer.alloc(nw * nh * 4);
	const sx = w / nw, sy = h / nh;
	for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) {
		const x0 = Math.floor(x * sx), x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
		const y0 = Math.floor(y * sy), y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
		let r = 0, g = 0, b = 0, a = 0, n = 0;
		for (let yy = y0; yy < y1 && yy < h; yy++) for (let xx = x0; xx < x1 && xx < w; xx++) {
			const i = (yy * w + xx) * 4, al = rgba[i + 3];
			r += rgba[i] * al; g += rgba[i + 1] * al; b += rgba[i + 2] * al; a += al; n++;
		}
		const o = (y * nw + x) * 4;
		if (a > 0) { out[o] = r / a; out[o + 1] = g / a; out[o + 2] = b / a; }
		out[o + 3] = n ? a / n : 0;
	}
	return out;
}
function packAsset (raw) {
	const z = zlib.deflateSync(raw, { level: 9 });
	const b = Buffer.alloc(4 + z.length);
	b.writeUInt32LE(raw.length, 0); z.copy(b, 4);
	return b;
}

// ---------------------------------------------------------------- main entry
// getAsset(md5ext) -> Promise<Buffer>
// returns { files: {path: Buffer}, warnings: [], settings, stats }
async function compileProject (project, getAsset, opts = {}) {
	const settings = Object.assign({}, readSettings(project), opts.settings || {});
	const classic = !isTwoScreenProject(project);
	const c = new Compiler(project, settings);
	c.setup();
	for (const ti of c.tinfo) c.compileTarget(ti);

	const files = {};
	let texCount = 0, sndCount = 0, texBytes = 0;
	const texCache = new Map(), sndCache = new Map();
	const log = opts.log || (() => {});

	const costumesOut = [], soundsOut = [];
	for (const ti of c.tinfo) {
		const cs = [];
		for (const co of ti.t.costumes || []) {
			const key = co.md5ext || (co.assetId + '.' + co.dataFormat);
			let entry = texCache.get(key);
			if (!entry) {
				try {
					const data = await getAsset(key);
					const res = co.bitmapResolution || 1;
					const img = await assets.rasterize(data, co.dataFormat, ti.t.isStage ? 1 : (opts.textureScale || 2), res, classic);
					// img: { rgba, w, h (pixels), lw, lh (logical size), scale (pixels per logical unit), ox, oy (logical offset of the image's top-left from the costume origin) }
					const file = texCount++;
					files[`t/${file}.bin`] = packAsset(makeTexture(img.rgba, img.w, img.h));
					texBytes += nextPow2(img.w) * nextPow2(img.h) * 4;
					// CPU copy at about 1 pixel per logical unit (max 512)
					let pw = Math.max(1, Math.round(img.lw)), ph = Math.max(1, Math.round(img.lh));
					const lim = 512;
					if (pw > lim || ph > lim) { const k = lim / Math.max(pw, ph); pw = Math.max(1, Math.round(pw * k)); ph = Math.max(1, Math.round(ph * k)); }
					const small = (pw === img.w && ph === img.h) ? img.rgba : resize(img.rgba, img.w, img.h, pw, ph);
					const m = Buffer.alloc(4 + pw * ph * 4);
					m.writeUInt16LE(pw, 0); m.writeUInt16LE(ph, 2); Buffer.from(small).copy(m, 4);
					files[`m/${file}.bin`] = packAsset(m);
					entry = { file, lw: img.lw, lh: img.lh, ox: img.ox || 0, oy: img.oy || 0 };
				} catch (e) {
					log(`costume ${co.name} of ${ti.t.name}: ${e.message}`);
					c.warn(`${ti.t.isStage ? 'backdrop' : 'costume'} "${co.name}" of ${ti.t.isStage ? 'the stage' : `sprite "${ti.t.name}"`} could not be read (${e.message}); it shows as nothing`);
					entry = { file: 0xFFFFFFFF, lw: 1, lh: 1, ox: 0, oy: 0 };
				}
				texCache.set(key, entry);
			}
			const res = co.bitmapResolution || 1;
			cs.push({ name: co.name, file: entry.file, w: entry.lw, h: entry.lh,
				cx: (co.rotationCenterX || 0) / res - entry.ox, cy: (co.rotationCenterY || 0) / res - entry.oy });
		}
		costumesOut.push(cs);
		const ss = [];
		for (const so of ti.t.sounds || []) {
			const key = so.md5ext || (so.assetId + '.' + so.dataFormat);
			let entry = sndCache.get(key);
			if (!entry) {
				try {
					const data = await getAsset(key);
					const pcm = await assets.decodeSound(data, so.dataFormat);
					const file = sndCount++;
					files[`s/${file}.bin`] = packAsset(Buffer.from(pcm.samples.buffer, pcm.samples.byteOffset, pcm.samples.byteLength));
					entry = { file, rate: pcm.rate, samples: pcm.samples.length };
				} catch (e) {
					log(`sound ${so.name} of ${ti.t.name}: ${e.message}`);
					c.warn(`sound "${so.name}" of ${ti.t.isStage ? 'the stage' : `sprite "${ti.t.name}"`} could not be read (${e.message}); it stays silent`);
					entry = { file: 0xFFFFFFFF, rate: 22050, samples: 0 };
				}
				sndCache.set(key, entry);
			}
			ss.push({ name: so.name, ...entry });
		}
		soundsOut.push(ss);
	}

	// ---- write project.bin
	const w = new W();
	w.bytes(Buffer.from('PBK1'));
	w.u32(1);
	let flags = 0;
	if (classic) flags |= FLAGS.CLASSIC;
	if (settings.fps60) flags |= FLAGS.FPS60;
	if (settings.turbo) flags |= FLAGS.TURBO;
	if (classic && settings.classicMirror !== false) flags |= FLAGS.CLASSIC_MIRROR;
	if (settings.p2p === false) flags |= FLAGS.NO_P2P;
	w.u32(flags);
	// strings are written last-known: make sure every string we need exists before writing the table
	const titleIdx = c.str(settings.title || 'Pocket Blocks game');
	const serverIdx = c.str(settings.server || '');
	const keymap = Object.assign({}, DEFAULT_KEYMAP, settings.keymap || {});
	const keyEntries = Object.entries(keymap).map(([k, btns]) => [c.str(k), (btns || []).reduce((m, b) => (m | buttonMask(b)) >>> 0, 0)]);
	const nameIdx = [];
	c.tinfo.forEach((ti, i) => {
		const t = ti.t;
		nameIdx.push(c.str(t.name));
		(t.isStage ? c.globalVars : ti.vars).forEach(v => { c.str(v.name); if (typeof v.value !== 'number' && typeof v.value !== 'boolean') c.str(v.value); });
		(t.isStage ? c.globalLists : ti.lists).forEach(l => { c.str(l.name); (l.value || []).forEach(it => { if (typeof it !== 'number' && typeof it !== 'boolean') c.str(it); }); });
		costumesOut[i].forEach(co => c.str(co.name));
		soundsOut[i].forEach(so => c.str(so.name));
	});
	c.broadcasts.forEach(b => c.str(b));
	const monitors = buildMonitors(project, c);

	const head = w;
	const body = new W();
	{
	const w = body;
	w.u32(titleIdx);
	w.u32(serverIdx);
	w.u32(keyEntries.length);
	for (const [k, m] of keyEntries) { w.u32(k); w.u32(m); }
	const code = c.code.out();
	w.u32(code.length); w.bytes(code);
	w.u32(c.procs.length);
	for (const p of c.procs) { w.u32(p.code); w.u16(p.nargs); w.u8(p.warp ? 1 : 0); w.u8(0); }
	w.u32(c.broadcasts.length);
	for (const b of c.broadcasts) w.u32(c.str(b));
	w.u32(c.tinfo.length);
	const writeValue = v => {
		if (typeof v === 'boolean') { w.u8(VAL.BOOL); w.u8(v ? 1 : 0); return; }
		if (typeof v === 'number' && Number.isFinite(v)) { w.u8(VAL.NUM); w.f64(v); return; }
		w.u8(VAL.STR); w.u32(c.str(v === null || v === undefined ? '' : String(v)));
	};
	c.tinfo.forEach((ti, i) => {
		const t = ti.t;
		w.u32(nameIdx[i]);
		w.u8(t.isStage ? 1 : 0);
		w.u8(t.isStage ? 1 : (t.visible !== false ? 1 : 0));
		w.u8(t.rotationStyle === 'left-right' ? 1 : t.rotationStyle === "don't rotate" ? 2 : 0);
		w.u8(t.draggable ? 1 : 0);
		w.f64(t.x || 0); w.f64(t.y || 0); w.f64(t.direction === undefined ? 90 : t.direction);
		w.f64(t.size === undefined ? 100 : t.size); w.f64(t.volume === undefined ? 100 : t.volume);
		w.f64(depthOf(project, t));
		w.u32(t.currentCostume || 0);
		w.i32(t.layerOrder || 0);
		const vars = t.isStage ? c.globalVars : ti.vars, lists = t.isStage ? c.globalLists : ti.lists;
		w.u32(vars.length);
		for (const v of vars) { w.u32(c.str(v.name)); writeValue(v.value); }
		w.u32(lists.length);
		for (const l of lists) { w.u32(c.str(l.name)); const items = Array.isArray(l.value) ? l.value : []; w.u32(items.length); items.forEach(writeValue); }
		w.u32(costumesOut[i].length);
		for (const co of costumesOut[i]) { w.u32(c.str(co.name)); w.u32(co.file); w.f32(co.w); w.f32(co.h); w.f32(co.cx); w.f32(co.cy); }
		w.u32(soundsOut[i].length);
		for (const so of soundsOut[i]) { w.u32(c.str(so.name)); w.u32(so.file); w.u32(so.rate); w.u32(so.samples); }
		w.u32(ti.scripts.length);
		for (const s of ti.scripts) { w.u8(s.hat); w.u8(s.restart); w.u16(0); w.u32(s.param >>> 0); w.u32(s.code); w.u32(s.cond); }
	});
	w.u32(monitors.length);
	for (const m of monitors) {
		w.u8(m.kind); w.u8(m.mode); w.u8(m.visible ? 1 : 0); w.u8(0);
		w.u32(m.target >>> 0); w.u32(m.index);
		w.f32(m.x); w.f32(m.y); w.f32(m.w); w.f32(m.h);
		w.u32(m.label);
	}
	}
	head.u32(c.strs.length);
	for (const s of c.strs) { const b = Buffer.from(s, 'utf8'); head.u32(b.length); head.bytes(b); }
	head.bytes(body.out());

	const raw = w.out();
	const z = zlib.deflateSync(raw, { level: 9 });
	const pb = Buffer.alloc(8 + z.length);
	pb.write('PBKZ', 0); pb.writeUInt32LE(raw.length, 4); z.copy(pb, 8);
	files['project.bin'] = pb;
	return {
		files, settings, classic,
		warnings: [...c.warnings],
		stats: { textures: texCount, sounds: sndCount, textureMB: texBytes / 1048576, codeBytes: c.code.n }
	};
}

function buildMonitors (project, c) {
	const out = [];
	for (const m of project.monitors || []) {
		if (m.opcode !== 'data_variable' && m.opcode !== 'data_listcontents') continue;
		const isList = m.opcode === 'data_listcontents';
		const name = isList ? (m.params && m.params.LIST) : (m.params && m.params.VARIABLE);
		let target = -1, index = -1;
		if (m.spriteName) {
			const i = c.tinfo.findIndex(ti => !ti.t.isStage && ti.t.name === m.spriteName);
			if (i < 0) continue;
			const ti = c.tinfo[i];
			index = isList ? (ti.listByName.get(name) ?? -1) : (ti.varByName.get(name) ?? -1);
			target = i;
		} else {
			index = isList ? (c.globalListByName.get(name) ?? -1) : (c.globalVarByName.get(name) ?? -1);
		}
		if (index < 0) continue;
		const label = m.spriteName ? `${m.spriteName}: ${name}` : name;
		out.push({ kind: isList ? 1 : 0, mode: isList ? 3 : m.mode === 'large' ? 1 : m.mode === 'slider' ? 2 : 0, visible: !!m.visible,
			target, index, x: m.x || 0, y: m.y || 0, w: m.width || 0, h: m.height || 0, label: c.str(label) });
	}
	return out;
}

// ---------------------------------------------------------------- settings stored in the project
const SETTINGS_MARKER = 'Pocket Blocks 3DS settings';
function readSettings (project) {
	const stage = project.targets.find(t => t.isStage);
	for (const cm of Object.values((stage && stage.comments) || {})) {
		const text = cm.text || '';
		if (!text.startsWith(SETTINGS_MARKER)) continue;
		const j = text.indexOf('{');
		if (j < 0) continue;
		try { return JSON.parse(text.slice(j)); } catch (e) { /* ignore */ }
	}
	return {};
}
function isTwoScreenProject (project) {
	// the editor sets the stage to 400 x 480 (both screens); TurboWarp keeps the size in its _twconfig_ comment
	const s = readSettings(project);
	if (s.screens === 'classic') return false;
	if (s.screens === 'dual') return true;
	const stage = project.targets.find(t => t.isStage);
	for (const cm of Object.values((stage && stage.comments) || {})) {
		const m = /_twconfig_/.test(cm.text || '') && /"width"\s*:\s*(\d+)[\s\S]*"height"\s*:\s*(\d+)/.exec(cm.text);
		if (m && +m[1] === 400 && +m[2] === 480) return true;
	}
	return false;
}
function depthOf (project, t) {
	const st = t.extensionStorage && t.extensionStorage.n3ds;
	if (st && typeof st.depth === 'number') return st.depth;
	const s = readSettings(project);
	if (s.depths && typeof s.depths[t.name] === 'number') return s.depths[t.name];
	return 0;
}

module.exports = { compileProject, readSettings, isTwoScreenProject, SETTINGS_MARKER, buttonMask, DEFAULT_KEYMAP };
