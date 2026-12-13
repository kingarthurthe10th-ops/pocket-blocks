// Loads the compiled project and runs its scripts the way Scratch's sequencer does.
#include "vm.h"
#include "render.h"
#include "audio.h"
#include "input.h"
#include "net.h"
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <math.h>
#include <zlib.h>

Project P;
Target *g_stage;
Target **g_targets; int g_ntargets, g_targetsCap;
Thr **g_threads; int g_nthreads, g_threadsCap;
bool g_redraw;
double g_timerStart;
// Like Scratch, the timer only moves forward once per frame: everything in one frame sees the same time.
// (A script that resets the timer every frame makes "when timer > 0" never fire, as in Scratch.)
double g_frameNow;
double vm_timer(void) { return g_frameNow - g_timerStart; }
void vm_reset_timer(void) { g_timerStart = g_frameNow; }
Str *g_answer;
int g_tempo = 60;
static int s_nextThreadId = 1, s_nextTargetId = 1;
static Target *s_originals[1024];   // index = sprite index
static Target *s_dead[MAX_CLONES * 2]; static int s_ndead;

double vm_now(void) { return (double)svcGetSystemTick() / SYSCLOCK_ARM11; }
const char *vm_str(uint32_t i) { return i < (uint32_t)P.nstrs ? P.strs[i]->s : ""; }

// ---------------------------------------------------------------- lists
void list_push(List *l, Value v) {
	if (l->len >= 200000) { v_release(v); return; }
	if (l->len == l->cap) { l->cap = l->cap ? l->cap * 2 : 8; l->items = realloc(l->items, l->cap * sizeof(Value)); }
	l->items[l->len++] = v;
}
void list_clear(List *l) {
	for (int i = 0; i < l->len; i++) v_release(l->items[i]);
	l->len = 0;
}
Str *list_contents(List *l) {
	bool single = true;
	for (int i = 0; i < l->len; i++) {
		Value v = l->items[i];
		if (!(v.t == V_STR && utf8_len(v.s->s, v.s->len) == 1)) { single = false; break; }
	}
	int total = 0;
	char nb[40];
	for (int i = 0; i < l->len; i++) total += (int)strlen(v_cstrtmp(l->items[i], nb, 40)) + 1;
	Str *r = str_new(NULL, total > 0 ? total - (single ? l->len : 1) : 0);
	char *o = r->s;
	for (int i = 0; i < l->len; i++) {
		if (i && !single) *o++ = ' ';
		const char *s = v_cstrtmp(l->items[i], nb, 40);
		int n = (int)strlen(s); memcpy(o, s, n); o += n;
	}
	*o = 0;
	r->len = (int)(o - r->s);
	return r;
}
static void list_copy(List *dst, const List *src) {
	dst->len = 0; dst->cap = 0; dst->items = NULL; dst->visible = src->visible;
	for (int i = 0; i < src->len; i++) list_push(dst, v_retain(src->items[i]));
}
// Cast.toListIndex: returns 1-based index, 0 invalid, -1 all
static int list_index(Value idx, int length, bool acceptAll) {
	if (idx.t == V_STR) {
		const char *s = idx.s->s;
		if (!strcmp(s, "all")) return acceptAll ? -1 : 0;
		if (!strcmp(s, "last")) return length > 0 ? length : 0;
		if (!strcmp(s, "random") || !strcmp(s, "any")) return length > 0 ? 1 + (int)(rand() % length) : 0;
	}
	double d = floor(v_tonum(idx));
	if (d < 1 || d > length) return 0;
	return (int)d;
}

// ---------------------------------------------------------------- loading
typedef struct { const uint8_t *p, *end; } Rd;
static uint8_t rd8(Rd *r) { return r->p < r->end ? *r->p++ : 0; }
static uint16_t rd16(Rd *r) { uint16_t v = 0; if (r->p + 2 <= r->end) memcpy(&v, r->p, 2); r->p += 2; return v; }
static uint32_t rd32(Rd *r) { uint32_t v = 0; if (r->p + 4 <= r->end) memcpy(&v, r->p, 4); r->p += 4; return v; }
static float rdf(Rd *r) { float v = 0; if (r->p + 4 <= r->end) memcpy(&v, r->p, 4); r->p += 4; return v; }
static double rdd(Rd *r) { double v = 0; if (r->p + 8 <= r->end) memcpy(&v, r->p, 8); r->p += 8; return v; }
static Str *rds(Rd *r) { uint32_t i = rd32(r); return i < (uint32_t)P.nstrs ? P.strs[i] : P.strs[0]; }
static Value rdv(Rd *r) {
	uint8_t t = rd8(r);
	if (t == V_NUM) return v_num(rdd(r));
	if (t == V_BOOL) return v_bool(rd8(r));
	return v_str(str_ref(rds(r)));
}

static Target *target_new(Sprite *s) {
	Target *t = calloc(1, sizeof(Target));
	t->spr = s; t->alive = true; t->id = s_nextTargetId++;
	t->vars = calloc(s->nvars ? s->nvars : 1, sizeof(Value));
	t->lists = calloc(s->nlists ? s->nlists : 1, sizeof(List));
	t->edge = calloc(s->nscripts ? s->nscripts : 1, 1);
	t->penH = 66.66; t->penS = 100; t->penV = 100; t->penT = 0; t->penSize = 1; t->penShade = 50;
	t->bubbleThread = -1;
	return t;
}

int g_topPenAt = -1;
static void targets_insert_raw(Target *t, int at) {
	if (g_ntargets == g_targetsCap) { g_targetsCap = g_targetsCap ? g_targetsCap * 2 : 64; g_targets = realloc(g_targets, g_targetsCap * sizeof(Target *)); }
	if (at < 0) at = 0;
	if (at > g_ntargets) at = g_ntargets;
	memmove(g_targets + at + 1, g_targets + at, (g_ntargets - at) * sizeof(Target *));
	g_targets[at] = t; g_ntargets++;
}
// at = index in g_targets; a sprite put at the top pen layer's index goes just above it
static void targets_insert(Target *t, int at) {
	if (at < 0) at = 0;
	if (at > g_ntargets) at = g_ntargets;
	if (g_topPenAt >= 0 && at < g_topPenAt) g_topPenAt++;
	targets_insert_raw(t, at);
}
int vm_target_index(Target *t) {
	for (int i = 0; i < g_ntargets; i++) if (g_targets[i] == t) return i;
	return -1;
}
static void targets_remove(Target *t) {
	int i = vm_target_index(t);
	if (i < 0) return;
	if (g_topPenAt >= 0 && i < g_topPenAt) g_topPenAt--;
	memmove(g_targets + i, g_targets + i + 1, (g_ntargets - i - 1) * sizeof(Target *));
	g_ntargets--;
}

bool vm_load(const char *path) {
	FILE *f = fopen(path, "rb");
	if (!f) return false;
	fseek(f, 0, SEEK_END); long n = ftell(f); fseek(f, 0, SEEK_SET);
	uint8_t *raw = malloc(n);
	fread(raw, 1, n, f); fclose(f);
	// zlib-compressed after an 8-byte header: "PBKZ" + u32 size
	uint8_t *buf = raw; long size = n;
	if (n > 8 && !memcmp(raw, "PBKZ", 4)) {
		uint32_t full; memcpy(&full, raw + 4, 4);
		buf = malloc(full); uLongf dl = full;
		if (uncompress(buf, &dl, raw + 8, n - 8) != Z_OK) { free(raw); free(buf); return false; }
		size = dl; free(raw);
	}
	Rd r = { buf, buf + size };
	if (memcmp(r.p, "PBK1", 4)) return false;
	r.p += 4;
	rd32(&r);   // version
	P.flags = rd32(&r);
	P.nstrs = rd32(&r);
	P.strs = malloc(sizeof(Str *) * (P.nstrs + 1));
	for (int i = 0; i < P.nstrs; i++) { uint32_t l = rd32(&r); P.strs[i] = str_perm((const char *)r.p, l); r.p += l; }
	if (!P.nstrs) { P.strs[0] = str_perm("", 0); P.nstrs = 1; }
	P.title = rds(&r);
	P.server = rds(&r);
	P.nkeys = rd32(&r);
	for (int i = 0; i < P.nkeys && i < 64; i++) { P.keynames[i] = rds(&r); P.keymap[i] = rd32(&r); }
	P.ncode = rd32(&r);
	P.code = malloc(P.ncode + 1);
	memcpy(P.code, r.p, P.ncode); P.code[P.ncode] = OP_HALT; r.p += P.ncode;
	P.nprocs = rd32(&r);
	P.procs = calloc(P.nprocs + 1, sizeof(Proc));
	for (int i = 0; i < P.nprocs; i++) { P.procs[i].code = rd32(&r); P.procs[i].nargs = rd16(&r); P.procs[i].warp = rd8(&r); rd8(&r); }
	P.nbroadcasts = rd32(&r);
	P.broadcasts = malloc(sizeof(Str *) * (P.nbroadcasts + 1));
	for (int i = 0; i < P.nbroadcasts; i++) P.broadcasts[i] = rds(&r);
	P.nsprites = rd32(&r);
	P.sprites = calloc(P.nsprites, sizeof(Sprite));
	int *layer = calloc(P.nsprites, sizeof(int));
	for (int si = 0; si < P.nsprites; si++) {
		Sprite *s = &P.sprites[si];
		s->name = rds(&r);
		s->isStage = rd8(&r);
		bool visible = rd8(&r); int rot = rd8(&r); bool drag = rd8(&r);
		double x = rdd(&r), y = rdd(&r), dir = rdd(&r), size = rdd(&r), vol = rdd(&r), depth = rdd(&r);
		int cur = rd32(&r); layer[si] = (int)rd32(&r);
		s->nvars = rd32(&r);
		s->varNames = malloc(sizeof(Str *) * (s->nvars + 1));
		Value *vinit = calloc(s->nvars + 1, sizeof(Value));
		for (int i = 0; i < s->nvars; i++) { s->varNames[i] = rds(&r); vinit[i] = rdv(&r); }
		s->nlists = rd32(&r);
		s->listNames = malloc(sizeof(Str *) * (s->nlists + 1));
		List *linit = calloc(s->nlists + 1, sizeof(List));
		for (int i = 0; i < s->nlists; i++) {
			s->listNames[i] = rds(&r);
			int ni = rd32(&r);
			for (int k = 0; k < ni; k++) list_push(&linit[i], rdv(&r));
		}
		s->ncostumes = rd32(&r);
		s->costumes = calloc(s->ncostumes + 1, sizeof(Costume));
		for (int i = 0; i < s->ncostumes; i++) {
			Costume *c = &s->costumes[i];
			c->name = rds(&r); c->file = rd32(&r);
			c->w = rdf(&r); c->h = rdf(&r); c->cx = rdf(&r); c->cy = rdf(&r);
		}
		s->nsounds = rd32(&r);
		s->sounds = calloc(s->nsounds + 1, sizeof(Sound));
		for (int i = 0; i < s->nsounds; i++) {
			Sound *so = &s->sounds[i];
			so->name = rds(&r); so->file = rd32(&r); so->rate = rd32(&r); so->samples = rd32(&r);
		}
		s->nscripts = rd32(&r);
		s->scripts = calloc(s->nscripts + 1, sizeof(Script));
		for (int i = 0; i < s->nscripts; i++) {
			Script *sc = &s->scripts[i];
			sc->hat = rd8(&r); sc->restart = rd8(&r); rd16(&r);
			sc->param = rd32(&r); sc->code = rd32(&r); sc->cond = rd32(&r);
		}
		Target *t = target_new(s);
		t->visible = visible; t->rotStyle = rot; t->draggable = drag;
		t->x = x; t->y = y; t->dir = dir; t->size = size; t->volume = vol; t->depth = depth;
		t->costume = cur < s->ncostumes ? cur : 0;
		for (int i = 0; i < s->nvars; i++) t->vars[i] = vinit[i];
		for (int i = 0; i < s->nlists; i++) t->lists[i] = linit[i];
		free(vinit); free(linit);
		s_originals[si] = t;
		if (s->isStage) g_stage = t;
	}
	// sprites in layer order
	for (int pass = 0; pass < P.nsprites; pass++) {
		int best = -1;
		for (int si = 0; si < P.nsprites; si++) {
			if (P.sprites[si].isStage || layer[si] == 0x7FFFFFFF) continue;
			if (best < 0 || layer[si] < layer[best]) best = si;
		}
		if (best < 0) break;
		targets_insert(s_originals[best], g_ntargets);
		layer[best] = 0x7FFFFFFF;
	}
	free(layer);
	P.nmonitors = rd32(&r);
	P.monitors = calloc(P.nmonitors + 1, sizeof(Monitor));
	for (int i = 0; i < P.nmonitors; i++) {
		Monitor *m = &P.monitors[i];
		m->kind = rd8(&r); m->mode = rd8(&r); m->visible = rd8(&r); rd8(&r);
		m->target = (int)rd32(&r); m->index = (int)rd32(&r);
		m->x = rdf(&r); m->y = rdf(&r); m->w = rdf(&r); m->h = rdf(&r);
		m->label = rds(&r);
	}
	if (!g_stage) return false;
	g_answer = str_perm("", 0);
	return true;
}

Target *vm_find_sprite(const char *name) {
	for (int i = 0; i < P.nsprites; i++)
		if (!P.sprites[i].isStage && !strcmp(P.sprites[i].name->s, name)) return s_originals[i];
	return NULL;
}
Target *vm_original_of_sprite(int si) { return s_originals[si]; }

// ---------------------------------------------------------------- variables
Value *vm_var(Thr *th, uint16_t ref) {
	static Value dummy;
	if (ref & 0x8000) { ref &= 0x7FFF; return ref < g_stage->spr->nvars ? &g_stage->vars[ref] : &dummy; }
	return ref < th->t->spr->nvars ? &th->t->vars[ref] : &dummy;
}
List *vm_list(Thr *th, uint16_t ref) {
	static List dummy;
	if (ref & 0x8000) { ref &= 0x7FFF; return ref < g_stage->spr->nlists ? &g_stage->lists[ref] : &dummy; }
	return ref < th->t->spr->nlists ? &th->t->lists[ref] : &dummy;
}

// ---------------------------------------------------------------- threads
static Thr *thread_new(Target *t, int script, uint32_t pc) {
	Thr *th = calloc(1, sizeof(Thr));
	th->id = s_nextThreadId++;
	th->t = t; th->script = script; th->pc = th->startPc = pc;
	th->cap = 16; th->stack = malloc(sizeof(Value) * th->cap);
	th->fcap = 4; th->frames = malloc(sizeof(Frame) * th->fcap);
	th->status = TH_RUNNING;
	th->netMsg = V_EMPTY; th->retval = V_EMPTY;
	if (g_nthreads == g_threadsCap) { g_threadsCap = g_threadsCap ? g_threadsCap * 2 : 64; g_threads = realloc(g_threads, g_threadsCap * sizeof(Thr *)); }
	g_threads[g_nthreads++] = th;
	return th;
}
static void thread_reset(Thr *th) {
	for (int i = 0; i < th->sp; i++) v_release(th->stack[i]);
	th->sp = 0; th->fp = 0; th->pc = th->startPc;
	memset(&th->bs, 0, sizeof th->bs);
	th->status = TH_RUNNING;
}
static void thread_free(Thr *th) {
	for (int i = 0; i < th->sp; i++) v_release(th->stack[i]);
	v_release(th->netMsg); v_release(th->retval);
	free(th->stack); free(th->frames); free(th);
}
static void thread_kill(Thr *th) {
	if (th->t && th->t->bubbleThread == th->id) { /* keep the bubble, like Scratch */ }
	th->status = TH_DONE;
}

Thr *vm_start_script(Target *t, int si, int tag) {
	Script *sc = &t->spr->scripts[si];
	for (int i = 0; i < g_nthreads; i++) {
		Thr *th = g_threads[i];
		if (th->t == t && th->script == si && th->status != TH_DONE) {
			if (!sc->restart) return NULL;
			thread_reset(th);
			th->tag = tag;
			return th;
		}
	}
	Thr *th = thread_new(t, si, sc->code);
	th->tag = tag;
	return th;
}

static bool hat_matches(Script *sc, int hat, uint32_t param) {
	if (sc->hat != hat) return false;
	switch (hat) {
	case HAT_KEY: {
		const char *k = vm_str(sc->param);
		if (!strcmp(k, "any")) return true;
		return !strcmp(k, vm_str(param));
	}
	case HAT_BROADCAST: case HAT_BUTTON:
		return sc->param == param;
	case HAT_BACKDROP:
		return !strcasecmp(vm_str(sc->param), vm_str(param));
	default: return true;
	}
}

int vm_start_hats(int hat, uint32_t param, Target *only, int tag) {
	int n = 0;
	if (only) {
		for (int si = 0; si < only->spr->nscripts; si++)
			if (hat_matches(&only->spr->scripts[si], hat, param) && vm_start_script(only, si, tag)) n++;
		return n;
	}
	// top-most sprite first, then the stage (like Scratch's executable targets, reversed)
	int count = g_ntargets;
	Target **snap = malloc(sizeof(Target *) * (count + 1));
	memcpy(snap, g_targets, sizeof(Target *) * count);
	for (int k = count - 1; k >= -1; k--) {
		Target *t = k < 0 ? g_stage : snap[k];
		if (!t->alive) continue;
		for (int si = 0; si < t->spr->nscripts; si++)
			if (hat_matches(&t->spr->scripts[si], hat, param) && vm_start_script(t, si, tag)) n++;
	}
	free(snap);
	return n;
}

void vm_stop_target_threads(Target *t, Thr *except) {
	for (int i = 0; i < g_nthreads; i++) {
		Thr *th = g_threads[i];
		if (th->t == t && th != except) thread_kill(th);
	}
}

// ---------------------------------------------------------------- clones & layers
Target *vm_make_clone(Target *of) {
	Target *orig = of->original ? of->original : of;
	if (of->spr->isStage) return NULL;
	int total = 0;
	for (int i = 0; i < g_ntargets; i++) if (g_targets[i]->isClone) total++;
	if (total >= MAX_CLONES) return NULL;
	Sprite *s = of->spr;
	Target *c = target_new(s);
	Value *vars = c->vars; List *lists = c->lists; uint8_t *edge = c->edge; int id = c->id;
	*c = *of;
	c->vars = vars; c->lists = lists; c->edge = edge; c->id = id;
	c->isClone = true; c->original = orig; c->alive = true;
	c->bubble = NULL; c->bubbleKind = 0; c->bubbleThread = -1; c->fxCache = NULL; c->netSeq = NULL;
	for (int i = 0; i < s->nvars; i++) c->vars[i] = v_retain(of->vars[i]);
	for (int i = 0; i < s->nlists; i++) list_copy(&c->lists[i], &of->lists[i]);
	memset(c->edge, 0, s->nscripts ? s->nscripts : 1);
	// just behind the sprite it was made from
	targets_insert(c, vm_target_index(of));
	s->clones++;
	vm_start_hats(HAT_CLONE_START, 0, c, 0);
	return c;
}

void vm_delete_clone(Target *t) {
	if (!t->isClone || !t->alive) return;
	t->alive = false;
	vm_stop_target_threads(t, NULL);
	audio_stop_target(t);
	targets_remove(t);
	t->spr->clones--;
	if (s_ndead < (int)(sizeof s_dead / sizeof s_dead[0])) s_dead[s_ndead++] = t;
}
static void free_target(Target *t) {
	for (int i = 0; i < t->spr->nvars; i++) v_release(t->vars[i]);
	for (int i = 0; i < t->spr->nlists; i++) { list_clear(&t->lists[i]); free(t->lists[i].items); }
	if (t->bubble) str_unref(t->bubble);
	render_free_fx(t);
	free(t->netSeq); free(t->vars); free(t->lists); free(t->edge); free(t);
}

// Layer positions count the top pen layer (once made) as one layer, as the editor does.
static int layer_pos(Target *t) {
	int i = vm_target_index(t);
	return g_topPenAt >= 0 && i >= g_topPenAt ? i + 1 : i;
}
static void target_to_layer(Target *t, int q) {
	if (vm_target_index(t) < 0) return;
	targets_remove(t);
	int n = g_ntargets + (g_topPenAt >= 0);
	if (q < 0) q = 0;
	if (q > n) q = n;
	if (g_topPenAt < 0) targets_insert_raw(t, q);
	else if (q <= g_topPenAt) { targets_insert_raw(t, q); g_topPenAt++; }
	else targets_insert_raw(t, q - 1);
	g_redraw = true;
}
void vm_target_front(Target *t) { target_to_layer(t, 1 << 30); }
void vm_target_back(Target *t) { target_to_layer(t, 0); }
void vm_target_layer(Target *t, int delta) {
	int q = layer_pos(t);
	if (q < 0) return;
	target_to_layer(t, q + delta);
}
void vm_toppen_make(void) { if (g_topPenAt < 0) { g_topPenAt = g_ntargets; g_redraw = true; } }
void vm_toppen_frontback(bool front) { vm_toppen_make(); g_topPenAt = front ? g_ntargets : 0; g_redraw = true; }
void vm_toppen_move(int delta) {
	vm_toppen_make();
	int p = g_topPenAt + delta;
	g_topPenAt = p < 0 ? 0 : p > g_ntargets ? g_ntargets : p;
	g_redraw = true;
}

// ---------------------------------------------------------------- interpreter
static inline void push(Thr *th, Value v) {
	if (th->sp == th->cap) { th->cap *= 2; th->stack = realloc(th->stack, sizeof(Value) * th->cap); }
	th->stack[th->sp++] = v;
}
static inline Value pop(Thr *th) { return th->sp > 0 ? th->stack[--th->sp] : v_num(0); }
static inline uint16_t op16(uint32_t pc) { uint16_t v; memcpy(&v, P.code + pc, 2); return v; }
static inline uint32_t op32(uint32_t pc) { uint32_t v; memcpy(&v, P.code + pc, 4); return v; }
static inline double opf64(uint32_t pc) { double v; memcpy(&v, P.code + pc, 8); return v; }

static Value set_value_num(double d) { return v_num(d); }

static void do_return(Thr *th) {
	Frame *f = &th->frames[th->fp - 1];
	while (th->sp > f->argBase) v_release(th->stack[--th->sp]);
	th->pc = f->ret;
	th->fp--;
}

static bool in_warp(Thr *th) { return th->fp > 0 && th->frames[th->fp - 1].warp; }

static void run_thread(Thr *th) {
	th->status = TH_RUNNING;
	th->warpStart = svcGetSystemTick();
	uint8_t *code = P.code;
	for (;;) {
		uint32_t pc = th->pc;
		uint8_t op = code[pc];
		switch (op) {
		case OP_NOP: th->pc = pc + 1; break;
		case OP_HALT:
			if (th->script >= 0 && net_thread_continue(th)) break;
			th->status = TH_DONE; return;
		case OP_PUSH_NUM: push(th, v_num(opf64(pc + 1))); th->pc = pc + 9; break;
		case OP_PUSH_STR: { uint32_t i = op32(pc + 1); push(th, v_str(str_ref(P.strs[i < (uint32_t)P.nstrs ? i : 0]))); th->pc = pc + 5; break; }
		case OP_PUSH_BOOL: push(th, v_bool(code[pc + 1])); th->pc = pc + 2; break;
		case OP_POP: v_release(pop(th)); th->pc = pc + 1; break;
		case OP_DUP: push(th, v_retain(th->stack[th->sp - 1])); th->pc = pc + 1; break;
		case OP_GETVAR: push(th, v_retain(*vm_var(th, op16(pc + 1)))); th->pc = pc + 3; break;
		case OP_SETVAR: {
			Value *v = vm_var(th, op16(pc + 1));
			Value nv = pop(th);
			v_release(*v); *v = nv;
			render_monitor_dirty();
			th->pc = pc + 3; break;
		}
		case OP_CHANGEVAR: {
			Value *v = vm_var(th, op16(pc + 1));
			Value d = pop(th);
			double n = v_tonum(*v) + v_tonum(d);
			v_release(d); v_release(*v); *v = v_num(n);
			render_monitor_dirty();
			th->pc = pc + 3; break;
		}
		case OP_GETARG: {
			int i = code[pc + 1];
			if (th->fp > 0 && i < th->frames[th->fp - 1].nargs) push(th, v_retain(th->stack[th->frames[th->fp - 1].argBase + i]));
			else push(th, v_num(0));
			th->pc = pc + 2; break;
		}
		case OP_JMP: th->pc = op32(pc + 1); break;
		case OP_JF: { Value c = pop(th); bool b = v_tobool(c); v_release(c); th->pc = b ? pc + 5 : op32(pc + 1); break; }
		case OP_JT: { Value c = pop(th); bool b = v_tobool(c); v_release(c); th->pc = b ? op32(pc + 1) : pc + 5; break; }
		case OP_LOOPYIELD:
			th->pc = pc + 1;
			if (!in_warp(th) || (svcGetSystemTick() - th->warpStart) > (uint64_t)(SYSCLOCK_ARM11 / 2)) { th->status = TH_YIELD; return; }
			break;
		case OP_YIELD: th->pc = pc + 1; th->status = TH_YIELD; return;
		case OP_REPEAT_INIT: { Value v = pop(th); double n = floor(v_tonum(v) + 0.5); v_release(v); push(th, v_num(n)); th->pc = pc + 1; break; }
		case OP_REPEAT_TEST: {
			Value *top = &th->stack[th->sp - 1];
			if (top->n < 0.5) { th->sp--; th->pc = op32(pc + 1); }
			else { top->n -= 1; th->pc = pc + 5; }
			break;
		}
		case OP_FOREACH_INIT: { Value v = pop(th); double n = floor(v_tonum(v) + 0.5); v_release(v); push(th, v_num(n)); push(th, v_num(0)); th->pc = pc + 1; break; }
		case OP_FOREACH_TEST: {
			Value *c = &th->stack[th->sp - 1], *n = &th->stack[th->sp - 2];
			if (c->n >= n->n) { th->sp -= 2; th->pc = op32(pc + 3); }
			else { c->n += 1; Value *var = vm_var(th, op16(pc + 1)); v_release(*var); *var = v_num(c->n); th->pc = pc + 7; }
			break;
		}
		case OP_CALL: {
			uint16_t pi = op16(pc + 1); int nargs = code[pc + 3];
			if (pi >= P.nprocs) { while (nargs--) v_release(pop(th)); th->pc = pc + 4; break; }
			bool parentWarp = in_warp(th);
			bool recursive = false;
			for (int i = 0; i < th->fp; i++) if (th->frames[i].proc == pi) { recursive = true; break; }
			if (th->fp == th->fcap) { th->fcap *= 2; th->frames = realloc(th->frames, sizeof(Frame) * th->fcap); }
			if (th->fp >= 4000) { th->status = TH_DONE; return; }   // runaway recursion
			Frame *f = &th->frames[th->fp++];
			f->ret = pc + 4; f->argBase = th->sp - nargs; f->nargs = nargs; f->proc = pi;
			f->warp = parentWarp || P.procs[pi].warp;
			if (f->warp && !parentWarp) th->warpStart = svcGetSystemTick();
			th->pc = P.procs[pi].code;
			if (recursive && !f->warp) { th->status = TH_YIELD; return; }
			break;
		}
		case OP_RET:
			if (th->fp == 0) { th->status = TH_DONE; return; }
			do_return(th);
			v_release(th->retval); th->retval = V_EMPTY;
			break;
		case OP_RETV: {
			Value v = pop(th);
			if (th->fp == 0) { v_release(v); th->status = TH_DONE; return; }
			do_return(th);
			v_release(th->retval); th->retval = v;
			break;
		}
		case OP_PUSHRET:
			push(th, th->retval); th->retval = V_EMPTY;
			th->pc = pc + 1; break;
		case OP_STOP_SCRIPT:
			if (th->fp == 0) { th->status = TH_DONE; return; }
			do_return(th);
			v_release(th->retval); th->retval = V_EMPTY;
			break;
		case OP_ADD: case OP_SUB: case OP_MUL: case OP_DIV: case OP_MOD: {
			Value b = pop(th), a = pop(th);
			double x = v_tonum(a), y = v_tonum(b), r = 0;
			v_release(a); v_release(b);
			switch (op) {
			case OP_ADD: r = x + y; break;
			case OP_SUB: r = x - y; break;
			case OP_MUL: r = x * y; break;
			case OP_DIV: r = x / y; break;
			default: r = fmod(x, y); if (r / y < 0) r += y; break;
			}
			push(th, set_value_num(r)); th->pc = pc + 1; break;
		}
		case OP_LT: case OP_GT: case OP_EQ: {
			Value b = pop(th), a = pop(th);
			int c = v_compare(a, b);
			v_release(a); v_release(b);
			push(th, v_bool(op == OP_LT ? c < 0 : op == OP_GT ? c > 0 : c == 0));
			th->pc = pc + 1; break;
		}
		case OP_AND: case OP_OR: {
			Value b = pop(th), a = pop(th);
			bool x = v_tobool(a), y = v_tobool(b);
			v_release(a); v_release(b);
			push(th, v_bool(op == OP_AND ? (x && y) : (x || y)));
			th->pc = pc + 1; break;
		}
		case OP_NOT: { Value a = pop(th); bool x = v_tobool(a); v_release(a); push(th, v_bool(!x)); th->pc = pc + 1; break; }
		case OP_JOIN: {
			Value b = pop(th), a = pop(th);
			Str *sa = v_tostr(a), *sb = v_tostr(b);
			Str *r = str_new(NULL, sa->len + sb->len);
			memcpy(r->s, sa->s, sa->len); memcpy(r->s + sa->len, sb->s, sb->len); r->s[r->len] = 0;
			str_unref(sa); str_unref(sb); v_release(a); v_release(b);
			push(th, v_str(r)); th->pc = pc + 1; break;
		}
		case OP_LIST_ADD: { List *l = vm_list(th, op16(pc + 1)); list_push(l, pop(th)); render_monitor_dirty(); th->pc = pc + 3; break; }
		case OP_LIST_DEL: {
			List *l = vm_list(th, op16(pc + 1)); Value idx = pop(th);
			int i = list_index(idx, l->len, true); v_release(idx);
			if (i == -1) list_clear(l);
			else if (i > 0) { v_release(l->items[i - 1]); memmove(l->items + i - 1, l->items + i, (l->len - i) * sizeof(Value)); l->len--; }
			render_monitor_dirty(); th->pc = pc + 3; break;
		}
		case OP_LIST_DELALL: list_clear(vm_list(th, op16(pc + 1))); render_monitor_dirty(); th->pc = pc + 3; break;
		case OP_LIST_INSERT: {
			List *l = vm_list(th, op16(pc + 1)); Value idx = pop(th), item = pop(th);
			int i = list_index(idx, l->len + 1, false); v_release(idx);
			if (i > 0 && l->len < 200000) {
				list_push(l, v_num(0));
				memmove(l->items + i, l->items + i - 1, (l->len - i) * sizeof(Value));
				l->items[i - 1] = item;
			} else v_release(item);
			render_monitor_dirty(); th->pc = pc + 3; break;
		}
		case OP_LIST_REPLACE: {
			List *l = vm_list(th, op16(pc + 1)); Value item = pop(th), idx = pop(th);
			int i = list_index(idx, l->len, false); v_release(idx);
			if (i > 0) { v_release(l->items[i - 1]); l->items[i - 1] = item; } else v_release(item);
			render_monitor_dirty(); th->pc = pc + 3; break;
		}
		case OP_LIST_ITEM: {
			List *l = vm_list(th, op16(pc + 1)); Value idx = pop(th);
			int i = list_index(idx, l->len, false); v_release(idx);
			push(th, i > 0 ? v_retain(l->items[i - 1]) : v_str(str_ref(V_EMPTY.s)));
			th->pc = pc + 3; break;
		}
		case OP_LIST_INDEXOF: case OP_LIST_CONTAINS: {
			List *l = vm_list(th, op16(pc + 1)); Value item = pop(th);
			int found = 0;
			for (int i = 0; i < l->len; i++) if (v_compare(l->items[i], item) == 0) { found = i + 1; break; }
			v_release(item);
			push(th, op == OP_LIST_INDEXOF ? v_num(found) : v_bool(found > 0));
			th->pc = pc + 3; break;
		}
		case OP_LIST_LEN: push(th, v_num(vm_list(th, op16(pc + 1))->len)); th->pc = pc + 3; break;
		case OP_LIST_CONTENTS: push(th, v_str(list_contents(vm_list(th, op16(pc + 1))))); th->pc = pc + 3; break;
		case OP_LIST_SHOW: case OP_LIST_HIDE: case OP_VAR_SHOW: case OP_VAR_HIDE:
			render_monitor_show(th, op16(pc + 1), op == OP_LIST_SHOW || op == OP_LIST_HIDE, op == OP_LIST_SHOW || op == OP_VAR_SHOW);
			th->pc = pc + 3; break;
		case OP_NATIVE_C: case OP_NATIVE_R: {
			uint16_t id = op16(pc + 1); int argc = code[pc + 3];
			Value out = v_num(0);
			Value *args = th->stack + th->sp - argc;
			int res = id < NAT__COUNT ? NATIVES[id](th, args, &out) : NR_DONE;
			if (th->status == TH_DONE) return;
			if (res == NR_RETRY) { th->status = TH_YIELD; return; }
			memset(&th->bs, 0, sizeof th->bs);
			for (int i = 0; i < argc; i++) v_release(pop(th));
			if (op == OP_NATIVE_R) push(th, out); else v_release(out);
			th->pc = pc + 4;
			if (th->status == TH_YIELD) return;   // a block that ends its turn (e.g. broadcast-and-wait start)
			break;
		}
		default:
			th->status = TH_DONE; return;
		}
	}
}

// ---------------------------------------------------------------- frame
static void sweep_threads(void) {
	int w = 0;
	for (int i = 0; i < g_nthreads; i++) {
		if (g_threads[i]->status == TH_DONE) thread_free(g_threads[i]);
		else g_threads[w++] = g_threads[i];
	}
	g_nthreads = w;
}

// Runs a predicate hat's condition code to completion and returns its value.
static Value eval_cond(Target *t, uint32_t pc) {
	Thr tmp; memset(&tmp, 0, sizeof tmp);
	tmp.t = t; tmp.pc = pc; tmp.cap = 16; tmp.stack = malloc(sizeof(Value) * 16); tmp.fcap = 4; tmp.frames = malloc(sizeof(Frame) * 4);
	tmp.netMsg = V_EMPTY; tmp.retval = V_EMPTY; tmp.script = -1;
	// run until HALT (no yielding blocks are allowed in a hat's input)
	for (int guard = 0; guard < 4 && tmp.status != TH_DONE; guard++) run_thread(&tmp);
	Value v = tmp.sp > 0 ? tmp.stack[--tmp.sp] : v_num(0);
	for (int i = 0; i < tmp.sp; i++) v_release(tmp.stack[i]);
	v_release(tmp.retval);
	free(tmp.stack); free(tmp.frames);
	return v;
}

static void edge_hats(void) {
	for (int k = g_ntargets; k >= 0; k--) {
		Target *t = k == g_ntargets ? g_stage : g_targets[k];
		Sprite *s = t->spr;
		for (int si = 0; si < s->nscripts; si++) {
			Script *sc = &s->scripts[si];
			if (sc->hat != HAT_GREATER || sc->cond == 0xFFFFFFFF) continue;
			// as in Scratch, a hat whose script is still running isn't checked again until it finishes
			bool running = false;
			for (int i = 0; i < g_nthreads && !running; i++)
				running = g_threads[i]->t == t && g_threads[i]->script == si && g_threads[i]->status != TH_DONE;
			if (running) continue;
			Value v = eval_cond(t, sc->cond);
			double thr = v_tonum(v); v_release(v);
			const char *what = vm_str(sc->param);
			double cur = !strcasecmp(what, "loudness") ? input_loudness() : vm_timer();
			bool now = cur > thr;
			if (now && !t->edge[si]) vm_start_script(t, si, 0);
			t->edge[si] = now;
		}
	}
}

void vm_frame(void) {
	g_frameNow = vm_now();
	g_redraw = false;
	double start = g_frameNow;
	double work = ((P.flags & PF_FPS60) ? 1.0 / 60 : 1.0 / 30) * 0.75;
	// Scratch checks "when … >" hats as new scripts queued after the ones already running,
	// so in the first pass they are checked once those have had their turn.
	int before = g_nthreads;
	bool hatsChecked = false;
	for (;;) {
		int active = 0;
		for (int i = 0; ; i++) {
			if (!hatsChecked && i == before) { edge_hats(); hatsChecked = true; }
			if (i >= g_nthreads) break;
			Thr *th = g_threads[i];
			if (th->status == TH_DONE || !th->t->alive) { th->status = TH_DONE; continue; }
			run_thread(th);
			if (th->status != TH_DONE) active++;
		}
		sweep_threads();
		if (!active) break;
		if (vm_now() - start >= work) break;
		if (g_redraw && !(P.flags & PF_TURBO)) break;
	}
	for (int i = 0; i < s_ndead; i++) free_target(s_dead[i]);
	s_ndead = 0;
}

void vm_stop_all(void) {
	for (int i = 0; i < g_nthreads; i++) thread_kill(g_threads[i]);
	sweep_threads();
	for (int i = g_ntargets - 1; i >= 0; i--) if (g_targets[i]->isClone) vm_delete_clone(g_targets[i]);
	for (int i = 0; i < s_ndead; i++) free_target(s_dead[i]);
	s_ndead = 0;
	audio_stop_all();
	Target *all[1025]; int n = 0;
	for (int i = 0; i < g_ntargets && n < 1024; i++) all[n++] = g_targets[i];
	all[n++] = g_stage;
	for (int i = 0; i < n; i++) {
		Target *t = all[i];
		memset(t->fx, 0, sizeof t->fx);
		t->sPitch = 0; t->sPan = 0;
		if (t->bubble) { str_unref(t->bubble); t->bubble = NULL; }
		t->bubbleKind = 0;
		render_free_fx(t);
	}
	net_on_stop();
	g_redraw = true;
}

void vm_green_flag(void) {
	vm_stop_all();
	g_frameNow = vm_now();
	g_timerStart = g_frameNow;
	vm_start_hats(HAT_FLAG, 0, NULL, 0);
}
