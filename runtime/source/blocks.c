// The blocks themselves (everything that isn't a core op), following scratch-vm's behaviour.
#include "vm.h"
#include "render.h"
#include "audio.h"
#include "input.h"
#include "net.h"
#include "n3ds.h"
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <math.h>
#include <time.h>

#define NAT(name) static int nat_##name(Thr *th, Value *a, Value *out)
#define T (th->t)
#define CLASSIC (P.flags & PF_CLASSIC)
#define SB(i, buf) v_cstrtmp(a[i], buf, sizeof buf)

static double rnd(void) { return (double)rand() / ((double)RAND_MAX + 1); }
static double stage_w(void) { return CLASSIC ? 480 : 400; }
static double stage_h(void) { return CLASSIC ? 360 : 480; }

static double limit_precision(double c) {
	double r = floor(c + 0.5);
	return fabs(c - r) < 1e-9 ? r : c;
}
static double wrap_clamp(double v, double lo, double hi) {
	double range = hi - lo + 1;
	return v - floor((v - lo) / range) * range;
}

// ---------------------------------------------------------------- target helpers (declared in vm.h)
void target_set_xy(Target *t, double x, double y, bool fromDrag) {
	if (t->spr->isStage || !isfinite(x) || !isfinite(y)) return;
	double ox = t->x, oy = t->y;
	t->x = x; t->y = y;
	if (!fromDrag) fence_target(t);
	if (t->penDown) pen_line(t, ox, oy, t->x, t->y);
	if (t->visible) g_redraw = true;
}
void target_set_dir(Target *t, double d) {
	if (!isfinite(d) || t->spr->isStage) return;
	t->dir = wrap_clamp(d, -179, 180);
	if (t->visible) g_redraw = true;
}
void target_set_size(Target *t, double s) {
	if (t->spr->isStage) return;
	if (t->costume >= 0 && t->costume < t->spr->ncostumes) {
		Costume *c = &t->spr->costumes[t->costume];
		double w = c->w > 0 ? c->w : 1, h = c->h > 0 ? c->h : 1;
		double mn = fmin(1, fmax(5 / w, 5 / h));
		double mx = fmin(1.5 * stage_w() / w, 1.5 * stage_h() / h);
		s = fmax(mn, fmin(mx, s / 100)) * 100;
	}
	t->size = s;
	if (t->visible) g_redraw = true;
}
static uint32_t str_index_of(Str *s) {
	for (int i = 0; i < P.nstrs; i++) if (P.strs[i] == s) return i;
	for (int i = 0; i < P.nstrs; i++) if (!strcmp(P.strs[i]->s, s->s)) return i;
	return 0;
}
void target_set_costume(Target *t, int idx) {
	int n = t->spr->ncostumes;
	if (n <= 0) return;
	idx = ((idx % n) + n) % n;
	t->costume = idx;
	if (t->visible || t->spr->isStage) g_redraw = true;
	if (t->spr->isStage) vm_start_hats(HAT_BACKDROP, str_index_of(t->spr->costumes[idx].name), NULL, 0);
}
void stage_set_backdrop(int idx, Thr *by) { (void)by; target_set_costume(g_stage, idx); }

static int costume_by_name(Sprite *s, const char *name) {
	for (int i = 0; i < s->ncostumes; i++) if (!strcmp(s->costumes[i].name->s, name)) return i;
	return -1;
}
// scratch's setCostume / setBackdrop rules; returns -1 for "no change"
int costume_lookup(Sprite *s, Value v, int current, bool isStage) {
	int n = s->ncostumes;
	if (n <= 0) return -1;
	if (v.t == V_NUM) return (int)wrap_clamp(floor(v.n + 0.5) - 1, 0, n - 1);
	char b[64]; const char *name = v_cstrtmp(v, b, sizeof b);
	int i = costume_by_name(s, name);
	if (i >= 0) return i;
	if (isStage) {
		if (!strcmp(name, "next backdrop")) return (current + 1) % n;
		if (!strcmp(name, "previous backdrop")) return (current - 1 + n) % n;
		if (!strcmp(name, "random backdrop")) { if (n <= 1) return current; int r = (int)(rnd() * (n - 1)); return r >= current ? r + 1 : r; }
	} else {
		if (!strcmp(name, "next costume")) return (current + 1) % n;
		if (!strcmp(name, "previous costume")) return (current - 1 + n) % n;
	}
	double d = v_jsnum(v);
	if (!isnan(d) && !v_is_whitespace(v)) return (int)wrap_clamp(floor(d + 0.5) - 1, 0, n - 1);
	return -1;
}

static int sound_lookup(Sprite *s, Value v) {
	int n = s->nsounds;
	if (n <= 0) return -1;
	if (v.t == V_NUM) return (int)wrap_clamp(floor(v.n + 0.5) - 1, 0, n - 1);
	char b[64]; const char *name = v_cstrtmp(v, b, sizeof b);
	for (int i = 0; i < n; i++) if (!strcmp(s->sounds[i].name->s, name)) return i;
	double d = v_jsnum(v);
	if (!isnan(d) && !v_is_whitespace(v)) return (int)wrap_clamp(floor(d + 0.5) - 1, 0, n - 1);
	return -1;
}

// a sprite named by a menu ("_mouse_", "_stage_", "_myself_", "_random_" are handled by callers)
static Target *sprite_target(const char *name) { return vm_find_sprite(name); }

static void random_position(double *x, double *y) {
	if (CLASSIC) { *x = floor(480 * (rnd() - 0.5) + 0.5); *y = floor(360 * (rnd() - 0.5) + 0.5); return; }
	*y = floor(480 * (rnd() - 0.5) + 0.5);
	*x = floor((*y < 0 ? 320 : 400) * (rnd() - 0.5) + 0.5);
}

static bool target_xy_of(const char *name, double *x, double *y) {
	if (!strcmp(name, "_mouse_")) { *x = input_mouse_x(); *y = input_mouse_y(); return true; }
	if (!strcmp(name, "_random_")) { random_position(x, y); return true; }
	Target *o = sprite_target(name);
	if (!o) return false;
	*x = o->x; *y = o->y;
	return true;
}

static uint32_t to_rgb(Value v, int *alpha) {
	*alpha = 255;
	if (v.t == V_STR && v.s->s[0] == '#') {
		const char *h = v.s->s + 1;
		unsigned r = 0, g = 0, b = 0;
		if (strlen(h) == 3) { sscanf(h, "%1x%1x%1x", &r, &g, &b); r *= 17; g *= 17; b *= 17; }
		else sscanf(h, "%2x%2x%2x", &r, &g, &b);
		return (r << 16) | (g << 8) | b;
	}
	double d = v_tonum(v);
	uint32_t u = (uint32_t)(int64_t)d;
	int al = (u >> 24) & 255;
	if (al) *alpha = al;
	return u & 0xFFFFFF;
}

static void rgb_to_hsv(uint32_t rgb, double *h, double *s, double *v) {
	double r = ((rgb >> 16) & 255) / 255.0, g = ((rgb >> 8) & 255) / 255.0, b = (rgb & 255) / 255.0;
	double mx = fmax(r, fmax(g, b)), mn = fmin(r, fmin(g, b)), d = mx - mn;
	*v = mx; *s = mx > 0 ? d / mx : 0;
	double hh = 0;
	if (d > 0) {
		if (mx == r) hh = (g - b) / d + (g < b ? 6 : 0);
		else if (mx == g) hh = (b - r) / d + 2;
		else hh = (r - g) / d + 4;
		hh *= 60;
	}
	*h = hh;
}

static bool wait_secs(Thr *th, double secs) {
	BlockState *bs = &th->bs;
	if (!bs->active) { bs->active = 1; bs->t0 = vm_now(); bs->dur = fmax(0, secs); return false; }
	return vm_now() - bs->t0 >= bs->dur;
}

// ---------------------------------------------------------------- motion
NAT(motion_movesteps) {
	double s = v_tonum(a[0]), r = (90 - T->dir) * M_PI / 180;
	target_set_xy(T, T->x + s * cos(r), T->y + s * sin(r), false);
	return NR_DONE;
}
NAT(motion_turnright) { target_set_dir(T, T->dir + v_tonum(a[0])); return NR_DONE; }
NAT(motion_turnleft) { target_set_dir(T, T->dir - v_tonum(a[0])); return NR_DONE; }
NAT(motion_goto) {
	char b[64]; double x, y;
	if (target_xy_of(SB(0, b), &x, &y)) target_set_xy(T, x, y, false);
	return NR_DONE;
}
NAT(motion_gotoxy) { target_set_xy(T, v_tonum(a[0]), v_tonum(a[1]), false); return NR_DONE; }
static int glide(Thr *th, double secs, double x, double y) {
	BlockState *bs = &th->bs;
	if (!bs->active) {
		bs->active = 1; bs->t0 = vm_now(); bs->dur = secs;
		bs->a = T->x; bs->b = T->y; bs->c = x; bs->d = y;
		if (secs <= 0) { target_set_xy(T, x, y, false); return NR_DONE; }
		return NR_RETRY;
	}
	double f = (vm_now() - bs->t0) / bs->dur;
	if (f < 1) { target_set_xy(T, bs->a + (bs->c - bs->a) * f, bs->b + (bs->d - bs->b) * f, false); return NR_RETRY; }
	target_set_xy(T, bs->c, bs->d, false);
	return NR_DONE;
}
NAT(motion_glideto) {
	char b[64]; double x = T->x, y = T->y;
	if (!th->bs.active) target_xy_of(SB(1, b), &x, &y);
	return glide(th, v_tonum(a[0]), x, y);
}
NAT(motion_glidesecstoxy) { return glide(th, v_tonum(a[0]), v_tonum(a[1]), v_tonum(a[2])); }
NAT(motion_pointindirection) { target_set_dir(T, v_tonum(a[0])); return NR_DONE; }
NAT(motion_pointtowards) {
	char b[64]; const char *n = SB(0, b);
	if (!strcmp(n, "_random_")) { target_set_dir(T, floor(rnd() * 360 + 0.5) - 180); return NR_DONE; }
	double x, y;
	if (!target_xy_of(n, &x, &y)) return NR_DONE;
	double dx = x - T->x, dy = y - T->y;
	target_set_dir(T, 90 - atan2(dy, dx) * 180 / M_PI);
	return NR_DONE;
}
NAT(motion_changexby) { target_set_xy(T, T->x + v_tonum(a[0]), T->y, false); return NR_DONE; }
NAT(motion_setx) { target_set_xy(T, v_tonum(a[0]), T->y, false); return NR_DONE; }
NAT(motion_changeyby) { target_set_xy(T, T->x, T->y + v_tonum(a[0]), false); return NR_DONE; }
NAT(motion_sety) { target_set_xy(T, T->x, v_tonum(a[0]), false); return NR_DONE; }
NAT(motion_ifonedgebounce) {
	Rect b;
	if (!target_bounds(T, &b)) return NR_DONE;
	double l, r, bt, tp;
	if (CLASSIC) { l = -240; r = 240; bt = -180; tp = 180; }
	else { tp = 240; bt = -240; l = T->y >= 0 ? -200 : -160; r = -l; }
	double dl = fmax(0, b.l - l), dt = fmax(0, tp - b.t), dr = fmax(0, r - b.r), db = fmax(0, b.b - bt);
	int near = 0; double m = dl;
	if (dt < m) { m = dt; near = 1; }
	if (dr < m) { m = dr; near = 2; }
	if (db < m) { m = db; near = 3; }
	if (m > 0) return NR_DONE;
	double rad = (90 - T->dir) * M_PI / 180, dx = cos(rad), dy = sin(rad);
	if (near == 0) dx = fmax(0.2, fabs(dx));
	else if (near == 1) dy = -fmax(0.2, fabs(dy));
	else if (near == 2) dx = -fmax(0.2, fabs(dx));
	else dy = fmax(0.2, fabs(dy));
	target_set_dir(T, 90 - atan2(dy, dx) * 180 / M_PI);
	double ox = T->x, oy = T->y;
	fence_target(T);
	double nx = T->x, ny = T->y;
	T->x = ox; T->y = oy;
	target_set_xy(T, nx, ny, false);
	return NR_DONE;
}
NAT(motion_setrotationstyle) {
	char b[64]; const char *s = SB(0, b);
	if (!strcmp(s, "left-right")) T->rotStyle = ROT_LR;
	else if (!strcmp(s, "don't rotate")) T->rotStyle = ROT_NONE;
	else if (!strcmp(s, "all around")) T->rotStyle = ROT_ALL;
	if (T->visible) g_redraw = true;
	return NR_DONE;
}
NAT(motion_xposition) { *out = v_num(limit_precision(T->x)); return NR_DONE; }
NAT(motion_yposition) { *out = v_num(limit_precision(T->y)); return NR_DONE; }
NAT(motion_direction) { *out = v_num(T->dir); return NR_DONE; }

// ---------------------------------------------------------------- looks
static int s_bubbleSeq = 1;
static void say(Target *t, Value msg, int kind, Thr *th) {
	if (t->bubble) { str_unref(t->bubble); t->bubble = NULL; }
	Str *s;
	if (msg.t == V_NUM && msg.n != floor(msg.n)) {
		char b[48]; double r = round(msg.n * 100) / 100; num_to_str(r, b); s = str_cstr(b);
	} else s = v_tostr(msg);
	if (s->len > 330) { Str *c = str_new(s->s, 330); str_unref(s); s = c; }
	t->bubble = s; t->bubbleKind = s->len ? kind : 0;
	t->bubbleThread = s_bubbleSeq++;
	(void)th;
	g_redraw = true;
}
NAT(looks_say) { if (!T->spr->isStage) say(T, a[0], 1, th); return NR_DONE; }
NAT(looks_think) { if (!T->spr->isStage) say(T, a[0], 2, th); return NR_DONE; }
static int say_for(Thr *th, Value *a, int kind) {
	if (T->spr->isStage) return NR_DONE;
	if (!th->bs.active) { say(T, a[0], kind, th); th->bs.i = T->bubbleThread; }
	if (!wait_secs(th, v_tonum(a[1]))) return NR_RETRY;
	if (T->bubbleThread == th->bs.i) { if (T->bubble) str_unref(T->bubble); T->bubble = NULL; T->bubbleKind = 0; g_redraw = true; }
	return NR_DONE;
}
NAT(looks_sayforsecs) { return say_for(th, a, 1); }
NAT(looks_thinkforsecs) { return say_for(th, a, 2); }
NAT(looks_switchcostumeto) {
	if (T->spr->isStage) return NR_DONE;
	int i = costume_lookup(T->spr, a[0], T->costume, false);
	if (i >= 0) target_set_costume(T, i);
	return NR_DONE;
}
NAT(looks_nextcostume) { if (!T->spr->isStage) target_set_costume(T, T->costume + 1); return NR_DONE; }
NAT(looks_switchbackdropto) {
	int i = costume_lookup(g_stage->spr, a[0], g_stage->costume, true);
	if (i >= 0) target_set_costume(g_stage, i);
	return NR_DONE;
}
static int s_waitTag = 1;
static bool tag_running(int tag) {
	for (int i = 0; i < g_nthreads; i++) if (g_threads[i]->tag == tag && g_threads[i]->status != TH_DONE) return true;
	return false;
}
NAT(looks_switchbackdroptoandwait) {
	BlockState *bs = &th->bs;
	if (!bs->active) {
		bs->active = 1;
		int i = costume_lookup(g_stage->spr, a[0], g_stage->costume, true);
		if (i < 0) return NR_DONE;
		int n = g_stage->spr->ncostumes;
		i = ((i % n) + n) % n;
		g_stage->costume = i; g_redraw = true;
		bs->i = ++s_waitTag;
		if (!vm_start_hats(HAT_BACKDROP, str_index_of(g_stage->spr->costumes[i].name), NULL, bs->i)) return NR_DONE;
		return NR_RETRY;
	}
	return tag_running(bs->i) ? NR_RETRY : NR_DONE;
}
NAT(looks_nextbackdrop) { target_set_costume(g_stage, g_stage->costume + 1); return NR_DONE; }
NAT(looks_changesizeby) { target_set_size(T, T->size + v_tonum(a[0])); return NR_DONE; }
NAT(looks_setsizeto) { target_set_size(T, v_tonum(a[0])); return NR_DONE; }
static int effect_index(const char *e) {
	static const char *names[] = { "color", "fisheye", "whirl", "pixelate", "mosaic", "brightness", "ghost" };
	for (int i = 0; i < FX_COUNT; i++) if (!strcasecmp(e, names[i])) return i;
	return -1;
}
static void set_effect(Target *t, int i, double v) {
	if (i == FX_GHOST) v = fmax(0, fmin(100, v));
	else if (i == FX_BRIGHTNESS) v = fmax(-100, fmin(100, v));
	t->fx[i] = v;
	if (t->visible) g_redraw = true;
}
NAT(looks_changeeffectby) { char b[32]; int i = effect_index(SB(0, b)); if (i >= 0) set_effect(T, i, T->fx[i] + v_tonum(a[1])); return NR_DONE; }
NAT(looks_seteffectto) { char b[32]; int i = effect_index(SB(0, b)); if (i >= 0) set_effect(T, i, v_tonum(a[1])); return NR_DONE; }
NAT(looks_cleargraphiceffects) { memset(T->fx, 0, sizeof T->fx); g_redraw = true; return NR_DONE; }
NAT(looks_show) { if (!T->spr->isStage) { T->visible = true; g_redraw = true; } return NR_DONE; }
NAT(looks_hide) { if (!T->spr->isStage) { T->visible = false; g_redraw = true; } return NR_DONE; }
NAT(looks_gotofrontback) {
	if (T->spr->isStage) return NR_DONE;
	char b[16];
	if (!strcmp(SB(0, b), "front")) vm_target_front(T); else vm_target_back(T);
	return NR_DONE;
}
NAT(looks_goforwardbackwardlayers) {
	if (T->spr->isStage) return NR_DONE;
	char b[16]; int n = (int)v_tonum(a[1]);
	vm_target_layer(T, !strcmp(SB(0, b), "forward") ? n : -n);
	return NR_DONE;
}
NAT(looks_costumenumbername) {
	char b[16];
	if (!strcmp(SB(0, b), "number")) *out = v_num(T->costume + 1);
	else *out = T->spr->ncostumes ? v_str(str_ref(T->spr->costumes[T->costume].name)) : V_EMPTY;
	return NR_DONE;
}
NAT(looks_backdropnumbername) {
	char b[16];
	if (!strcmp(SB(0, b), "number")) *out = v_num(g_stage->costume + 1);
	else *out = g_stage->spr->ncostumes ? v_str(str_ref(g_stage->spr->costumes[g_stage->costume].name)) : V_EMPTY;
	return NR_DONE;
}
NAT(looks_size) { *out = v_num(floor(T->size + 0.5)); return NR_DONE; }

// ---------------------------------------------------------------- sound
NAT(sound_play) { int i = sound_lookup(T->spr, a[0]); if (i >= 0) audio_play(T, i); return NR_DONE; }
NAT(sound_playuntildone) {
	BlockState *bs = &th->bs;
	if (!bs->active) {
		bs->active = 1;
		int i = sound_lookup(T->spr, a[0]);
		bs->i = i >= 0 ? audio_play(T, i) : 0;
		return bs->i ? NR_RETRY : NR_DONE;
	}
	return audio_playing(bs->i) ? NR_RETRY : NR_DONE;
}
NAT(sound_stopallsounds) { audio_stop_all(); return NR_DONE; }
static void sound_effect(Target *t, const char *e, double v, bool change) {
	if (!strcasecmp(e, "pitch")) t->sPitch = fmax(-360, fmin(360, change ? t->sPitch + v : v));
	else if (!strcasecmp(e, "pan")) t->sPan = fmax(-100, fmin(100, change ? t->sPan + v : v));
	audio_target_changed(t);
}
NAT(sound_changeeffectby) { char b[16]; sound_effect(T, SB(0, b), v_tonum(a[1]), true); return NR_DONE; }
NAT(sound_seteffectto) { char b[16]; sound_effect(T, SB(0, b), v_tonum(a[1]), false); return NR_DONE; }
NAT(sound_cleareffects) { T->sPitch = 0; T->sPan = 0; audio_target_changed(T); return NR_DONE; }
NAT(sound_changevolumeby) { T->volume = fmax(0, fmin(100, T->volume + v_tonum(a[0]))); audio_target_changed(T); return NR_DONE; }
NAT(sound_setvolumeto) { T->volume = fmax(0, fmin(100, v_tonum(a[0]))); audio_target_changed(T); return NR_DONE; }
NAT(sound_volume) { *out = v_num(T->volume); return NR_DONE; }

// ---------------------------------------------------------------- events
static int broadcast_index(Value v) {
	char b[128]; const char *n = v_cstrtmp(v, b, sizeof b);
	for (int i = 0; i < P.nbroadcasts; i++) if (!strcasecmp(P.broadcasts[i]->s, n)) return i;
	return -1;
}
NAT(event_broadcast) { int i = broadcast_index(a[0]); if (i >= 0) vm_start_hats(HAT_BROADCAST, i, NULL, 0); return NR_DONE; }
NAT(event_broadcastandwait) {
	BlockState *bs = &th->bs;
	if (!bs->active) {
		bs->active = 1;
		int i = broadcast_index(a[0]);
		if (i < 0) return NR_DONE;
		bs->i = ++s_waitTag;
		if (!vm_start_hats(HAT_BROADCAST, i, NULL, bs->i)) return NR_DONE;
		return NR_RETRY;
	}
	return tag_running(bs->i) ? NR_RETRY : NR_DONE;
}

// ---------------------------------------------------------------- control
NAT(control_wait) { return wait_secs(th, v_tonum(a[0])) ? NR_DONE : NR_RETRY; }
NAT(control_stop) {
	char b[48]; const char *o = SB(0, b);
	if (!strcmp(o, "all")) { vm_stop_all(); th->status = TH_DONE; return NR_DONE; }
	vm_stop_target_threads(T, th);   // "other scripts in sprite/stage"
	return NR_DONE;
}
NAT(control_create_clone_of) {
	char b[64]; const char *n = SB(0, b);
	Target *src = !strcmp(n, "_myself_") ? T : sprite_target(n);
	if (src) vm_make_clone(src);
	return NR_DONE;
}
NAT(control_delete_this_clone) {
	if (!T->isClone) return NR_DONE;
	vm_delete_clone(T);
	th->status = TH_DONE;
	return NR_DONE;
}
static int s_counter;
NAT(control_get_counter) { *out = v_num(s_counter); return NR_DONE; }
NAT(control_incr_counter) { s_counter++; return NR_DONE; }
NAT(control_clear_counter) { s_counter = 0; return NR_DONE; }

// ---------------------------------------------------------------- sensing
NAT(sensing_touchingobject) {
	char b[64]; const char *n = SB(0, b);
	bool r = false;
	// as in Scratch, a hidden (or fully ghosted) sprite still touches the mouse and the edge;
	// only sprite-to-sprite touching needs both sprites shown
	if (!strcmp(n, "_mouse_")) r = target_hit(T, input_mouse_x(), input_mouse_y());
	else if (!strcmp(n, "_edge_")) r = touching_edge(T);
	else {
		for (int i = 0; i < g_ntargets && !r; i++) {
			Target *o = g_targets[i];
			if (o != T && o->alive && !strcmp(o->spr->name->s, n)) r = touching_target(T, o);
		}
	}
	*out = v_bool(r);
	return NR_DONE;
}
NAT(sensing_touchingcolor) { int al; *out = v_bool(touching_color(T, to_rgb(a[0], &al), false, 0)); return NR_DONE; }
NAT(sensing_coloristouchingcolor) { int al; uint32_t mine = to_rgb(a[0], &al); *out = v_bool(touching_color(T, to_rgb(a[1], &al), true, mine)); return NR_DONE; }
NAT(sensing_distanceto) {
	char b[64]; const char *n = SB(0, b);
	double x, y;
	if (T->spr->isStage || strcmp(n, "_random_") == 0 || !target_xy_of(n, &x, &y)) { *out = v_num(10000); return NR_DONE; }
	*out = v_num(sqrt((x - T->x) * (x - T->x) + (y - T->y) * (y - T->y)));
	return NR_DONE;
}
NAT(sensing_askandwait) {
	BlockState *bs = &th->bs;
	char b[256];
	if (!bs->active) {
		// show the question in a bubble for one frame first (like Scratch), then open the keyboard
		bs->active = 1;
		if (!T->spr->isStage && T->visible && a[0].t != V_NUM && a[0].s && a[0].s->len) say(T, a[0], 1, th);
		return NR_RETRY;
	}
	Str *ans = input_ask(SB(0, b));
	str_unref(g_answer); g_answer = ans;
	if (!T->spr->isStage && T->bubble) { str_unref(T->bubble); T->bubble = NULL; T->bubbleKind = 0; }
	return NR_DONE;
}
NAT(sensing_answer) { *out = v_str(str_ref(g_answer)); return NR_DONE; }
NAT(sensing_keypressed) {
	char b[64]; const char *k = SB(0, b);
	char low[64]; int i = 0;
	for (; k[i] && i < 63; i++) low[i] = (k[i] >= 'A' && k[i] <= 'Z' && k[1] == 0) ? k[i] + 32 : k[i];
	low[i] = 0;
	*out = v_bool(input_key_down(low));
	return NR_DONE;
}
NAT(sensing_mousedown) { *out = v_bool(input_touching()); return NR_DONE; }
NAT(sensing_mousex) { *out = v_num(limit_precision(input_mouse_x())); return NR_DONE; }
NAT(sensing_mousey) { *out = v_num(limit_precision(input_mouse_y())); return NR_DONE; }
NAT(sensing_setdragmode) { char b[32]; T->draggable = !strcmp(SB(0, b), "draggable"); return NR_DONE; }
NAT(sensing_loudness) { *out = v_num(input_loudness()); return NR_DONE; }
NAT(sensing_timer) { *out = v_num(vm_timer()); return NR_DONE; }
NAT(sensing_resettimer) { vm_reset_timer(); return NR_DONE; }
NAT(sensing_of) {
	char pb[128], ob[128];
	const char *prop = SB(0, pb), *obj = SB(1, ob);
	Target *o = !strcmp(obj, "_stage_") ? g_stage : sprite_target(obj);
	if (!o) { *out = v_num(0); return NR_DONE; }
	if (o->spr->isStage) {
		if (!strcmp(prop, "background #") || !strcmp(prop, "backdrop #")) { *out = v_num(o->costume + 1); return NR_DONE; }
		if (!strcmp(prop, "backdrop name")) { *out = v_str(str_ref(o->spr->costumes[o->costume].name)); return NR_DONE; }
		if (!strcmp(prop, "volume")) { *out = v_num(o->volume); return NR_DONE; }
	} else {
		if (!strcmp(prop, "x position")) { *out = v_num(limit_precision(o->x)); return NR_DONE; }
		if (!strcmp(prop, "y position")) { *out = v_num(limit_precision(o->y)); return NR_DONE; }
		if (!strcmp(prop, "direction")) { *out = v_num(o->dir); return NR_DONE; }
		if (!strcmp(prop, "costume #")) { *out = v_num(o->costume + 1); return NR_DONE; }
		if (!strcmp(prop, "costume name")) { *out = v_str(str_ref(o->spr->costumes[o->costume].name)); return NR_DONE; }
		if (!strcmp(prop, "size")) { *out = v_num(floor(o->size + 0.5)); return NR_DONE; }
		if (!strcmp(prop, "volume")) { *out = v_num(o->volume); return NR_DONE; }
	}
	for (int i = 0; i < o->spr->nvars; i++) if (!strcmp(o->spr->varNames[i]->s, prop)) { *out = v_retain(o->vars[i]); return NR_DONE; }
	*out = v_num(0);
	return NR_DONE;
}
NAT(sensing_current) {
	char b[32]; const char *w = SB(0, b);
	time_t now = time(NULL);
	struct tm *tm = gmtime(&now);   // the 3DS clock is local time already
	double r = 0;
	if (!strcasecmp(w, "year")) r = tm->tm_year + 1900;
	else if (!strcasecmp(w, "month")) r = tm->tm_mon + 1;
	else if (!strcasecmp(w, "date")) r = tm->tm_mday;
	else if (!strcasecmp(w, "dayofweek")) r = tm->tm_wday + 1;
	else if (!strcasecmp(w, "hour")) r = tm->tm_hour;
	else if (!strcasecmp(w, "minute")) r = tm->tm_min;
	else if (!strcasecmp(w, "second")) r = tm->tm_sec;
	*out = v_num(r);
	return NR_DONE;
}
NAT(sensing_dayssince2000) { *out = v_num(((double)osGetTime() - 3155673600000.0) / 86400000.0); return NR_DONE; }
NAT(sensing_username) { *out = v_cstr(n3ds_username()); return NR_DONE; }

// ---------------------------------------------------------------- operators
NAT(operator_random) {
	double f = v_tonum(a[0]), t = v_tonum(a[1]);
	double lo = fmin(f, t), hi = fmax(f, t);
	if (lo == hi) { *out = v_num(lo); return NR_DONE; }
	if (v_is_int(a[0]) && v_is_int(a[1])) *out = v_num(lo + floor(rnd() * (hi + 1 - lo)));
	else *out = v_num(rnd() * (hi - lo) + lo);
	return NR_DONE;
}
NAT(operator_letter_of) {
	double idx = v_tonum(a[0]) - 1;
	Str *s = v_tostr(a[1]);
	int len = utf8_len(s->s, s->len);
	if (idx < 0 || idx >= len || isnan(idx)) { *out = V_EMPTY; str_unref(s); return NR_DONE; }
	int i = (int)idx;
	int o = utf8_offset(s->s, s->len, i), e = utf8_offset(s->s, s->len, i + 1);
	*out = v_str(str_new(s->s + o, e - o));
	str_unref(s);
	return NR_DONE;
}
NAT(operator_length) { Str *s = v_tostr(a[0]); *out = v_num(utf8_len(s->s, s->len)); str_unref(s); return NR_DONE; }
NAT(operator_contains) {
	Str *x = v_tostr(a[0]), *y = v_tostr(a[1]);
	*out = v_bool(str_icontains(x->s, y->s));
	str_unref(x); str_unref(y);
	return NR_DONE;
}
NAT(operator_round) { *out = v_num(floor(v_tonum(a[0]) + 0.5)); return NR_DONE; }
static double fix10(double v) { return round(v * 1e10) / 1e10; }
NAT(operator_mathop) {
	char b[16]; const char *op = SB(0, b);
	double n = v_tonum(a[1]), r = 0;
	if (!strcmp(op, "abs")) r = fabs(n);
	else if (!strcmp(op, "floor")) r = floor(n);
	else if (!strcmp(op, "ceiling")) r = ceil(n);
	else if (!strcmp(op, "sqrt")) r = sqrt(n);
	else if (!strcmp(op, "sin")) r = fix10(sin(M_PI * n / 180));
	else if (!strcmp(op, "cos")) r = fix10(cos(M_PI * n / 180));
	else if (!strcmp(op, "tan")) {
		double ang = fmod(n, 360);
		if (ang == -270 || ang == 90) r = INFINITY;
		else if (ang == -90 || ang == 270) r = -INFINITY;
		else r = fix10(tan(M_PI * ang / 180));
	}
	else if (!strcmp(op, "asin")) r = asin(n) * 180 / M_PI;
	else if (!strcmp(op, "acos")) r = acos(n) * 180 / M_PI;
	else if (!strcmp(op, "atan")) r = atan(n) * 180 / M_PI;
	else if (!strcmp(op, "ln")) r = log(n);
	else if (!strcmp(op, "log")) r = log10(n);
	else if (!strcmp(op, "e ^")) r = exp(n);
	else if (!strcmp(op, "10 ^")) r = pow(10, n);
	*out = v_num(r);
	return NR_DONE;
}

// ---------------------------------------------------------------- pen
NAT(pen_clear) { pen_clear(); return NR_DONE; }
NAT(pen_stamp) { if (!T->spr->isStage) pen_stamp(T); return NR_DONE; }
NAT(pen_penDown) { if (!T->spr->isStage) { T->penDown = true; pen_line(T, T->x, T->y, T->x, T->y); } return NR_DONE; }
NAT(pen_penUp) { T->penDown = false; return NR_DONE; }
NAT(pen_drawOnLayer) { char b[16]; if (!T->spr->isStage) T->penTop = !strcmp(SB(0, b), "top"); return NR_DONE; }
NAT(pen_clearLayer) { char b[16]; pen_clear_layers(!strcmp(SB(0, b), "top") ? 2 : 1); return NR_DONE; }
NAT(pen_topLayerFrontBack) { char b[16]; vm_toppen_frontback(strcmp(SB(0, b), "back") != 0); return NR_DONE; }
NAT(pen_topLayerForwardBackward) {
	char b[16]; int n = (int)v_tonum(a[1]);
	vm_toppen_move(!strcmp(SB(0, b), "backward") ? -n : n);
	return NR_DONE;
}
NAT(pen_setPenColorToColor) {
	int al; uint32_t rgb = to_rgb(a[0], &al);
	double h, s, v; rgb_to_hsv(rgb, &h, &s, &v);
	T->penH = h / 360 * 100; T->penS = s * 100; T->penV = v * 100; T->penT = 100 * (1 - al / 255.0);
	return NR_DONE;
}
static void pen_param(Target *t, const char *p, double v, bool change) {
	if (!strcmp(p, "color")) { double c = change ? t->penH + v : v; c = fmod(c, 100); if (c < 0) c += 100; t->penH = c; }
	else if (!strcmp(p, "saturation")) t->penS = fmax(0, fmin(100, change ? t->penS + v : v));
	else if (!strcmp(p, "brightness")) t->penV = fmax(0, fmin(100, change ? t->penV + v : v));
	else if (!strcmp(p, "transparency")) t->penT = fmax(0, fmin(100, change ? t->penT + v : v));
}
NAT(pen_changePenColorParamBy) { char b[32]; pen_param(T, SB(0, b), v_tonum(a[1]), true); return NR_DONE; }
NAT(pen_setPenColorParamTo) { char b[32]; pen_param(T, SB(0, b), v_tonum(a[1]), false); return NR_DONE; }
NAT(pen_changePenSizeBy) { T->penSize = fmax(1, fmin(1200, T->penSize + v_tonum(a[0]))); return NR_DONE; }
NAT(pen_setPenSizeTo) { T->penSize = fmax(1, fmin(1200, v_tonum(a[0]))); return NR_DONE; }
static void legacy_pen(Target *t) {
	double h = t->penH * 360 / 100, r, g, b;
	{ double hh = fmod(h, 360) / 60; int i = (int)floor(hh); double f = hh - i, q = 1 - f;
	  switch (((i % 6) + 6) % 6) { case 0: r = 1; g = f; b = 0; break; case 1: r = q; g = 1; b = 0; break; case 2: r = 0; g = 1; b = f; break;
	  case 3: r = 0; g = q; b = 1; break; case 4: r = f; g = 0; b = 1; break; default: r = 1; g = 0; b = q; break; } }
	double shade = t->penShade > 100 ? 200 - t->penShade : t->penShade;
	if (shade < 50) { double k = (10 + shade) / 60; r *= k; g *= k; b *= k; }
	else { double k = (shade - 50) / 60; r = r + (1 - r) * k; g = g + (1 - g) * k; b = b + (1 - b) * k; }
	uint32_t rgb = ((uint32_t)(r * 255 + .5) << 16) | ((uint32_t)(g * 255 + .5) << 8) | (uint32_t)(b * 255 + .5);
	double hh, s, v; rgb_to_hsv(rgb, &hh, &s, &v);
	t->penH = hh / 360 * 100; t->penS = s * 100; t->penV = v * 100;
}
NAT(pen_setPenShadeToNumber) { double s = fmod(v_tonum(a[0]), 200); if (s < 0) s += 200; T->penShade = s; legacy_pen(T); return NR_DONE; }
NAT(pen_changePenShadeBy) { double s = fmod(T->penShade + v_tonum(a[0]), 200); if (s < 0) s += 200; T->penShade = s; legacy_pen(T); return NR_DONE; }
NAT(pen_setPenHueToNumber) { double h = fmod(v_tonum(a[0]) / 2, 100); if (h < 0) h += 100; T->penH = h; T->penT = 0; legacy_pen(T); return NR_DONE; }
NAT(pen_changePenHueBy) { double h = fmod(T->penH + v_tonum(a[0]) / 2, 100); if (h < 0) h += 100; T->penH = h; legacy_pen(T); return NR_DONE; }

// ---------------------------------------------------------------- music
static double beats_secs(Value v) { double b = fmax(0, fmin(100, v_tonum(v))); return 60.0 / g_tempo * b; }
NAT(music_playDrumForBeats) {
	if (!th->bs.active) {
		int d = (int)wrap_clamp(floor(v_tonum(a[0]) + 0.5), 1, 18);
		audio_drum(T, d);
	}
	return wait_secs(th, beats_secs(a[1])) ? NR_DONE : NR_RETRY;
}
NAT(music_restForBeats) { return wait_secs(th, beats_secs(a[0])) ? NR_DONE : NR_RETRY; }
NAT(music_playNoteForBeats) {
	if (!th->bs.active) {
		double note = fmax(0, fmin(130, v_tonum(a[0])));
		double secs = beats_secs(a[1]);
		if (secs > 0) audio_note(T, note, secs, T->instrument ? T->instrument : 1);
	}
	return wait_secs(th, beats_secs(a[1])) ? NR_DONE : NR_RETRY;
}
NAT(music_setInstrument) { T->instrument = (int)wrap_clamp(floor(v_tonum(a[0]) + 0.5), 1, 21); return NR_DONE; }
NAT(music_setTempo) { g_tempo = (int)fmax(20, fmin(500, v_tonum(a[0]))); return NR_DONE; }
NAT(music_changeTempo) { g_tempo = (int)fmax(20, fmin(500, g_tempo + v_tonum(a[0]))); return NR_DONE; }
NAT(music_getTempo) { *out = v_num(g_tempo); return NR_DONE; }

// ---------------------------------------------------------------- 3DS
NAT(n3ds_buttonPressed) { char b[32]; uint32_t m = input_button_mask(SB(0, b)); *out = v_bool(m && (input_held() & m)); return NR_DONE; }
NAT(n3ds_circlePad) { char b[8]; *out = v_num(input_circle(SB(0, b)[0] == 'y')); return NR_DONE; }
NAT(n3ds_cStick) { char b[8]; *out = v_num(input_cstick(SB(0, b)[0] == 'y')); return NR_DONE; }
NAT(n3ds_touchX) { *out = v_num(input_touch_px()); return NR_DONE; }
NAT(n3ds_touchY) { *out = v_num(input_touch_py()); return NR_DONE; }
NAT(n3ds_isTouching) { *out = v_bool(input_touching()); return NR_DONE; }
NAT(n3ds_goToScreen) {
	char b[16]; bool bottom = !strcasecmp(SB(0, b), "bottom");
	if (T->spr->isStage || CLASSIC) return NR_DONE;
	if (bottom && T->y >= 0) target_set_xy(T, fmax(-160, fmin(160, T->x)), T->y - 240, false);
	else if (!bottom && T->y < 0) target_set_xy(T, T->x, T->y + 240, false);
	return NR_DONE;
}
NAT(n3ds_currentScreen) { *out = v_cstr(!CLASSIC && T->y < 0 ? "bottom" : "top"); return NR_DONE; }
NAT(n3ds_setDepth) { T->depth = v_tonum(a[0]); g_redraw = true; return NR_DONE; }
NAT(n3ds_changeDepth) { T->depth += v_tonum(a[0]); g_redraw = true; return NR_DONE; }
NAT(n3ds_depth) { *out = v_num(T->depth); return NR_DONE; }
NAT(n3ds_slider3D) { *out = v_num(floor(osGet3DSliderState() * 100 + 0.5)); return NR_DONE; }
NAT(n3ds_is3D) { *out = v_bool(osGet3DSliderState() > 0); return NR_DONE; }
static int axis_of(Value v) { char b[16]; const char *s = v_cstrtmp(v, b, 16); return !strcasecmp(s, "pitch") || !strcasecmp(s, "x") ? 0 : (!strcasecmp(s, "roll") || !strcasecmp(s, "y")) ? 1 : 2; }
NAT(n3ds_gyro) { *out = v_num(round(input_gyro(axis_of(a[0])) * 10) / 10); return NR_DONE; }
NAT(n3ds_accel) { *out = v_num(round(input_accel(axis_of(a[0])) * 100) / 100); return NR_DONE; }
NAT(n3ds_tilt) { char b[24]; *out = v_num(round(input_tilt(strstr(SB(0, b), "forward") ? 1 : 0))); return NR_DONE; }
NAT(n3ds_battery) { *out = v_num(n3ds_battery()); return NR_DONE; }
NAT(n3ds_charging) { *out = v_bool(n3ds_charging()); return NR_DONE; }
NAT(n3ds_wifiStrength) { *out = v_num(osGetWifiStrength()); return NR_DONE; }
NAT(n3ds_steps) { *out = v_num(n3ds_steps()); return NR_DONE; }
NAT(n3ds_headphones) { *out = v_bool(n3ds_headphones()); return NR_DONE; }
NAT(n3ds_isNew3DS) { *out = v_bool(n3ds_is_new()); return NR_DONE; }
NAT(n3ds_backlight) {
	char b[16], c[16];
	render_set_backlight(!strcasecmp(SB(0, b), "bottom"), strcasecmp(SB(1, c), "off") != 0);
	return NR_DONE;
}
NAT(n3ds_saveData) { Str *v = v_tostr(a[0]), *k = v_tostr(a[1]); n3ds_save(k->s, v->s); str_unref(v); str_unref(k); return NR_DONE; }
NAT(n3ds_loadData) { Str *k = v_tostr(a[0]); *out = v_cstr(n3ds_load(k->s)); str_unref(k); return NR_DONE; }
NAT(n3ds_cameraShow) { char b[24], c[16]; n3ds_camera_show(SB(0, b), !strcasecmp(SB(1, c), "bottom")); return NR_DONE; }
NAT(n3ds_takePhoto) { char b[24]; return n3ds_take_photo(T, SB(0, b), &th->bs) ? NR_DONE : NR_RETRY; }
NAT(n3ds_recordSound) {
	BlockState *bs = &th->bs;
	bool started = bs->active;
	int16_t *pcm = NULL; int n = 0, rate = 16360;
	if (!input_mic_record(v_tonum(a[0]), &pcm, &n, &rate, &started)) { bs->active = 1; return NR_RETRY; }
	if (pcm && n > 0) audio_add_sound(T->spr, "recording", pcm, n, rate);
	return NR_DONE;
}

// ---------------------------------------------------------------- network
NAT(net_fetch) { char b[1024]; return net_do_fetch(th, SB(0, b), NULL, out); }
NAT(net_post) {
	Str *body = v_tostr(a[0]); char b[1024];
	int r = net_do_fetch(th, SB(1, b), body->s, out);
	str_unref(body);
	return r;
}
NAT(net_json) { Str *p = v_tostr(a[0]), *j = v_tostr(a[1]); *out = v_str(net_json_get(j->s, p->s)); str_unref(p); str_unref(j); return NR_DONE; }
NAT(net_status) { *out = v_num(net_status_code()); return NR_DONE; }
NAT(net_host) { char r[64], m[32]; return net_do_host(th, SB(0, r), net_mode_from(SB(1, m))); }
NAT(net_find) { char m[32]; return net_do_find(th, net_mode_from(SB(0, m))); }
NAT(net_roomsFound) { *out = v_str(net_rooms_text()); return NR_DONE; }
NAT(net_roomCount) { *out = v_num(net_room_count()); return NR_DONE; }
NAT(net_roomName) { *out = v_cstr(net_room_name((int)v_tonum(a[0]))); return NR_DONE; }
NAT(net_join) { char r[64], m[32]; return net_do_join(th, SB(0, r), net_mode_from(SB(1, m))); }
NAT(net_leave) { net_leave(); return NR_DONE; }
NAT(net_connected) { *out = v_bool(net_connected()); return NR_DONE; }
NAT(net_myNumber) { *out = v_num(net_my_number()); return NR_DONE; }
NAT(net_playerCount) { *out = v_num(net_player_count()); return NR_DONE; }
NAT(net_playerName) { *out = v_cstr(net_player_name((int)v_tonum(a[0]))); return NR_DONE; }
NAT(net_send) {
	Str *m = v_tostr(a[0]);
	char b[32]; const char *to = SB(1, b);
	int dest = (!strcasecmp(to, "everyone") || !strcasecmp(to, "all")) ? 0 : (int)v_tonum(a[1]);
	net_send(m->s, dest);
	str_unref(m);
	return NR_DONE;
}
NAT(net_message) {
	if (th->script >= 0 && th->t->spr->scripts[th->script].hat == HAT_NET_MESSAGE) *out = v_retain(th->netMsg);
	else *out = net_last_message();
	return NR_DONE;
}
NAT(net_sender) {
	if (th->script >= 0 && th->t->spr->scripts[th->script].hat == HAT_NET_MESSAGE) *out = v_num(th->netSender);
	else *out = v_num(net_last_sender());
	return NR_DONE;
}
NAT(net_setShared) { Str *n = v_tostr(a[0]); net_set_shared(n->s, a[1]); str_unref(n); return NR_DONE; }
NAT(net_shared) { Str *n = v_tostr(a[0]); *out = net_get_shared(n->s, (int)v_tonum(a[1])); str_unref(n); return NR_DONE; }
NAT(net_lastPlayer) { *out = v_num(th->hatPlayer); return NR_DONE; }
NAT(net_setServer) { char b[128]; net_set_server(SB(0, b)); return NR_DONE; }
NAT(net_link) { *out = v_cstr(net_link((int)v_tonum(a[0]))); return NR_DONE; }
NAT(net_ping) { *out = v_num(net_ping((int)v_tonum(a[0]))); return NR_DONE; }

// ---------------------------------------------------------------- table
const NativeFn NATIVES[] = {
#define X(n, r, a) nat_##n,
	NATIVE_LIST(X)
#undef X
};
const uint8_t NATIVE_ARGC[] = {
#define X(n, r, a) a,
	NATIVE_LIST(X)
#undef X
};
