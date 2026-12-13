// Collision tests done on the CPU from each costume's pixels (like Scratch's CPU silhouette checks).
#include "render.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>

uint32_t *costume_pixels(Costume *c, int *w, int *h);

#define CLASSIC (P.flags & PF_CLASSIC)

void stage_bounds_at(double y, float *l, float *r, float *b, float *t) {
	if (CLASSIC) { *l = -240; *r = 240; *b = -180; *t = 180; return; }
	if (y < 0) { *l = -160; *r = 160; *b = -240; *t = 0; }
	else { *l = -200; *r = 200; *b = 0; *t = 240; }
}

static Costume *cur_costume(Target *t) {
	if (t->costume < 0 || t->costume >= t->spr->ncostumes) return NULL;
	return &t->spr->costumes[t->costume];
}

static void target_angle(Target *t, double *ang, bool *flip) {
	*ang = 0; *flip = false;
	if (t->spr->isStage) return;
	if (t->rotStyle == ROT_ALL) *ang = (t->dir - 90) * M_PI / 180;
	else if (t->rotStyle == ROT_LR) *flip = t->dir < 0;
}

bool target_bounds(Target *t, Rect *out) {
	Costume *c = cur_costume(t);
	if (!c) return false;
	double k = t->size / 100, ang; bool flip;
	target_angle(t, &ang, &flip);
	double cs = cos(ang), sn = sin(ang);
	// costume corners relative to the rotation centre, y up
	double cx = flip ? c->w - c->cx : c->cx;
	double xs[2] = { -cx * k, (c->w - cx) * k }, ys[2] = { c->cy * k, (c->cy - c->h) * k };
	float l = 1e9f, r = -1e9f, b = 1e9f, tp = -1e9f;
	for (int i = 0; i < 2; i++) for (int j = 0; j < 2; j++) {
		// screen rotation is clockwise for positive angles; in y-up space that is (x cos + y sin, -x sin + y cos)
		double X = xs[i] * cs + ys[j] * sn, Y = -xs[i] * sn + ys[j] * cs;
		X += t->x; Y += t->y;
		if (X < l) l = X;
		if (X > r) r = X;
		if (Y < b) b = Y;
		if (Y > tp) tp = Y;
	}
	out->l = l; out->r = r; out->b = b; out->t = tp;
	return true;
}

// Stage point -> costume pixel; returns the RGBA pixel or 0.
uint32_t target_color_at(Target *t, double x, double y) {
	Costume *c = cur_costume(t);
	if (!c) return 0;
	int pw, ph;
	uint32_t *pix = costume_pixels(c, &pw, &ph);
	if (!pix) return 0;
	double k = t->size / 100, ang; bool flip;
	if (k == 0) return 0;
	target_angle(t, &ang, &flip);
	double dx = x - t->x, dy = y - t->y;
	double cs = cos(ang), sn = sin(ang);
	// inverse of the rotation in target_bounds
	double lx = dx * cs - dy * sn, ly = dx * sn + dy * cs;
	lx /= k; ly /= k;
	if (flip) lx = -lx;
	double u = lx + c->cx, v = c->cy - ly;   // logical costume coords from the top-left
	int px = (int)floor(u * pw / c->w), py = (int)floor(v * ph / c->h);
	if (px < 0 || py < 0 || px >= pw || py >= ph) return 0;
	return pix[py * pw + px];
}

bool target_hit(Target *t, double x, double y) {
	return (target_color_at(t, x, y) >> 24) > 0;
}

bool touching_target(Target *a, Target *b) {
	if (!a->visible || !b->visible || a == b) return false;
	Rect ra, rb;
	if (!target_bounds(a, &ra) || !target_bounds(b, &rb)) return false;
	float l = fmaxf(ra.l, rb.l), r = fminf(ra.r, rb.r), bt = fmaxf(ra.b, rb.b), tp = fminf(ra.t, rb.t);
	if (l >= r || bt >= tp) return false;
	float step = 1;
	float area = (r - l) * (tp - bt);
	if (area > 40000) step = 2;
	for (float y = floorf(bt) + 0.5f; y < tp; y += step)
		for (float x = floorf(l) + 0.5f; x < r; x += step)
			if (target_hit(a, x, y) && target_hit(b, x, y)) return true;
	return false;
}

bool touching_edge(Target *t) {
	Rect b;
	if (!target_bounds(t, &b)) return false;
	float l, r, bt, tp;
	float sl, sr, sb, st;
	stage_bounds_at(t->y, &sl, &sr, &sb, &st);
	if (CLASSIC) return b.l < sl || b.r > sr || b.b < sb || b.t > st;
	// the whole 3DS: top screen above y=0, the narrower bottom screen below; the seam between them is open
	l = b.l; r = b.r; bt = b.b; tp = b.t;
	if (tp > 240 || bt < -240) return true;
	if (tp > 0 && (l < -200 || r > 200)) return true;
	if (bt < 0 && (l < -160 || r > 160)) return true;
	return false;
}

static uint32_t blend_over(uint32_t dst, uint32_t src, float alphaMul) {
	float a = ((src >> 24) & 255) / 255.0f * alphaMul;
	if (a <= 0) return dst;
	uint8_t *d = (uint8_t *)&dst, *s = (uint8_t *)&src;
	uint32_t out;
	uint8_t *o = (uint8_t *)&out;
	for (int i = 0; i < 3; i++) o[i] = (uint8_t)(s[i] * a + d[i] * (1 - a));
	o[3] = 255;
	return out;
}

// The colour of everything except `self` at a stage point, composited in layer order.
static uint32_t world_color_except(Target *self, double x, double y) {
	uint32_t c = 0xFFFFFFFF;   // white
	c = blend_over(c, target_color_at(g_stage, x, y), 1);
	uint32_t pen = pen_pixel(0, x, y);
	if (pen >> 24) c = blend_over(c, pen, 1);
	for (int i = 0; i <= g_ntargets; i++) {
		if (i == g_topPenAt) { uint32_t top = pen_pixel(1, x, y); if (top >> 24) c = blend_over(c, top, 1); }
		if (i == g_ntargets) break;
		Target *t = g_targets[i];
		if (t == self || !t->visible || !t->alive) continue;
		uint32_t p = target_color_at(t, x, y);
		if (p >> 24) c = blend_over(c, p, 1 - fminf(fmaxf((float)t->fx[FX_GHOST], 0), 100) / 100);
	}
	return c;
}

static bool color_match(uint32_t a, uint32_t rgb) {
	uint8_t r = a, g = a >> 8, b = a >> 16;
	uint8_t R = rgb >> 16, G = rgb >> 8, B = rgb;
	return (r & 0xF8) == (R & 0xF8) && (g & 0xF8) == (G & 0xF8) && (b & 0xF0) == (B & 0xF0);
}

// rgb as 0xRRGGBB. With useMask, only this sprite's pixels of maskRgb count (colour is touching colour).
bool touching_color(Target *t, uint32_t rgb, bool useMask, uint32_t maskRgb) {
	if (!t->visible) return false;
	Rect b;
	if (!target_bounds(t, &b)) return false;
	float sl, sr, sb, st;
	if (CLASSIC) { sl = -240; sr = 240; sb = -180; st = 180; } else { sl = -200; sr = 200; sb = -240; st = 240; }
	float l = fmaxf(b.l, sl), r = fminf(b.r, sr), bt = fmaxf(b.b, sb), tp = fminf(b.t, st);
	float step = ((r - l) * (tp - bt) > 30000) ? 2 : 1;
	for (float y = floorf(bt) + 0.5f; y < tp; y += step)
		for (float x = floorf(l) + 0.5f; x < r; x += step) {
			uint32_t mine = target_color_at(t, x, y);
			if (!(mine >> 24)) continue;
			if (useMask && !color_match(mine, maskRgb)) continue;
			if (color_match(world_color_except(t, x, y), rgb)) return true;
		}
	return false;
}

Target *pick_target(double x, double y) {
	for (int i = g_ntargets - 1; i >= 0; i--) {
		Target *t = g_targets[i];
		if (!t->visible || !t->alive) continue;
		if (t->fx[FX_GHOST] >= 100) continue;
		if (target_hit(t, x, y)) return t;
	}
	return NULL;
}

// Keeps a sprite at least partly on the stage (Scratch keeps 15 px inside).
void fence_target(Target *t) {
	Rect b;
	if (!target_bounds(t, &b)) return;
	float sl, sr, sb, st;
	if (CLASSIC) { sl = -240; sr = 240; sb = -180; st = 180; }
	else { sb = -240; st = 240; if (t->y < 0) { sl = -160; sr = 160; } else { sl = -200; sr = 200; } }
	float inset = fminf(15, floorf(fminf(b.r - b.l, b.t - b.b) / 2));
	double dx = 0, dy = 0;
	if (b.r < sl + inset) dx = sl + inset - b.r;
	if (b.l > sr - inset) dx = sr - inset - b.l;
	if (b.t < sb + inset) dy = sb + inset - b.t;
	if (b.b > st - inset) dy = st - inset - b.b;
	// scratch-render rounds the fenced position to whole numbers
	if (dx > 0) t->x = ceil(t->x + dx); else if (dx < 0) t->x = floor(t->x + dx);
	if (dy > 0) t->y = ceil(t->y + dy); else if (dy < 0) t->y = floor(t->y + dy);
}
