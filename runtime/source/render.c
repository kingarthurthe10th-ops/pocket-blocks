// Drawing: both screens, stereoscopic 3D, pen layers, speech bubbles and variable monitors.
#include "render.h"
#include "texutil.h"
#include "input.h"
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <math.h>
#include <zlib.h>

static C3D_RenderTarget *s_topL, *s_topR, *s_bot;
static C2D_TextBuf s_tb;
static CFNT_s *s_font;
static bool s_monDirty = true;
static bool s_backlight[2] = { true, true };

// ---- pen layers, [layer][screen]. Layer 0 is the normal pen (behind every sprite); layer 1 is the top pen layer,
// which sits among the sprites at g_topPenAt and is made the first time something uses it.
// Screens: non-classic [0] top 400x240 in 512x256, [1] bottom 320x240 in 512x256; classic [0] 480x360 in 512x512
static C3D_Tex s_penTex[2][2];
static C3D_RenderTarget *s_penTgt[2][2];
static bool s_penMade[2], s_penFailed[2];
static int s_npen;
static bool s_penClearPending[2] = { true, true };

typedef struct {
	uint8_t kind;           // 0 line, 1 stamp, 2 clear
	uint8_t layer;          // line/stamp: 0 normal, 1 top; clear: bit mask (1 normal, 2 top)
	float x0, y0, x1, y1, w;
	uint32_t color;         // C2D colour (ABGR)
	// stamp snapshot
	Target snap;
} PenOp;
static PenOp *s_penq; static int s_npenq, s_penqCap;

// ---- camera backdrop
static C3D_Tex s_camTex; static bool s_camOn[2], s_camInit; static Tex3DS_SubTexture s_camSub; static C2D_Image s_camImg;

typedef struct FxCache {
	int costume;
	float key[5];
	bool valid;
	C3D_Tex tex;
	Tex3DS_SubTexture sub;
	C2D_Image img;
} FxCache;

#define CLASSIC (P.flags & PF_CLASSIC)

static bool pen_make_layer(int L) {
	if (s_penMade[L] || s_penFailed[L]) return s_penMade[L];
	for (int i = 0; i < s_npen; i++) {
		int h = CLASSIC ? 512 : 256;
		if (!C3D_TexInitVRAM(&s_penTex[L][i], 512, h, GPU_RGBA8)) {
			// no video memory left: the top layer's drawing goes on the normal pen layer instead
			for (int k = 0; k < i; k++) { C3D_RenderTargetDelete(s_penTgt[L][k]); C3D_TexDelete(&s_penTex[L][k]); }
			s_penFailed[L] = true;
			return false;
		}
		C3D_TexSetFilter(&s_penTex[L][i], GPU_LINEAR, GPU_LINEAR);
		s_penTgt[L][i] = C3D_RenderTargetCreateFromTex(&s_penTex[L][i], GPU_TEXFACE_2D, 0, -1);
	}
	s_penMade[L] = true;
	s_penClearPending[L] = true;
	return true;
}

void render_init(void) {
	gfxInitDefault();
	gfxSet3D(true);
	C3D_Init(C3D_DEFAULT_CMDBUF_SIZE * 2);
	C2D_Init(16384);
	C2D_Prepare();
	s_topL = C2D_CreateScreenTarget(GFX_TOP, GFX_LEFT);
	s_topR = C2D_CreateScreenTarget(GFX_TOP, GFX_RIGHT);
	s_bot = C2D_CreateScreenTarget(GFX_BOTTOM, GFX_LEFT);
	s_tb = C2D_TextBufNew(8192);
	s_font = fontGetSystemFont();
	s_npen = CLASSIC ? 1 : 2;
	pen_make_layer(0);
}

void render_exit(void) {
	C2D_TextBufDelete(s_tb);
	C2D_Fini();
	C3D_Fini();
	gfxExit();
}

void render_monitor_dirty(void) { s_monDirty = true; }

// ---------------------------------------------------------------- costumes
void costume_ensure(Costume *c) {
	if (c->loaded || c->file < 0) return;
	char path[64];
	snprintf(path, sizeof path, "romfs:/t/%d.bin", c->file);
	uint8_t *data; uint32_t size;
	if (!tex_read_file(path, &data, &size) || size < 12) { c->file = -1; return; }
	uint16_t tw, th, iw, ih;
	memcpy(&tw, data, 2); memcpy(&th, data + 2, 2); memcpy(&iw, data + 4, 2); memcpy(&ih, data + 6, 2);
	if (!C3D_TexInit(&c->tex, tw, th, GPU_RGBA8)) { free(data); c->file = -1; return; }
	memcpy(c->tex.data, data + 8, (size_t)tw * th * 4);
	free(data);
	C3D_TexFlush(&c->tex);
	C3D_TexSetFilter(&c->tex, GPU_LINEAR, GPU_LINEAR);
	C3D_TexSetWrap(&c->tex, GPU_CLAMP_TO_EDGE, GPU_CLAMP_TO_EDGE);
	c->sub.width = iw; c->sub.height = ih;
	c->sub.left = 0; c->sub.top = 1; c->sub.right = (float)iw / tw; c->sub.bottom = 1 - (float)ih / th;
	c->img.tex = &c->tex; c->img.subtex = &c->sub;
	c->loaded = true;
}

static void costume_ensure_pix(Costume *c) {
	if (c->pix || c->file < 0) return;
	char path[64];
	snprintf(path, sizeof path, "romfs:/m/%d.bin", c->file);
	uint8_t *data; uint32_t size;
	if (!tex_read_file(path, &data, &size) || size < 4) return;
	uint16_t w, h; memcpy(&w, data, 2); memcpy(&h, data + 2, 2);
	c->pix = malloc((size_t)w * h * 4);
	memcpy(c->pix, data + 4, (size_t)w * h * 4);
	c->pw = w; c->ph = h;
	free(data);
}
uint32_t *costume_pixels(Costume *c, int *w, int *h) { costume_ensure_pix(c); *w = c->pw; *h = c->ph; return c->pix; }

// ---------------------------------------------------------------- effects made on the CPU
static float clampf(float v, float a, float b) { return v < a ? a : v > b ? b : v; }

static void rgb2hsv(float r, float g, float b, float *h, float *s, float *v) {
	float mx = fmaxf(r, fmaxf(g, b)), mn = fminf(r, fminf(g, b)), d = mx - mn;
	*v = mx; *s = mx > 0 ? d / mx : 0;
	if (d <= 0) { *h = 0; return; }
	float hh;
	if (mx == r) hh = (g - b) / d; else if (mx == g) hh = 2 + (b - r) / d; else hh = 4 + (r - g) / d;
	hh /= 6; if (hh < 0) hh += 1;
	*h = hh;
}
static void hsv2rgb(float h, float s, float v, float *r, float *g, float *b) {
	float i = floorf(h * 6), f = h * 6 - i, p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
	switch (((int)i) % 6) {
	case 0: *r = v; *g = t; *b = p; break;
	case 1: *r = q; *g = v; *b = p; break;
	case 2: *r = p; *g = v; *b = t; break;
	case 3: *r = p; *g = q; *b = v; break;
	case 4: *r = t; *g = p; *b = v; break;
	default: *r = v; *g = p; *b = q; break;
	}
}

// Applies colour/fisheye/whirl/pixelate/mosaic like Scratch's shader. Output is RGBA rows.
void fx_apply(const uint32_t *src, int w, int h, const double *fx, uint32_t *dst) {
	float color = fmodf((float)fx[FX_COLOR] / 200.0f, 1.0f); if (color < 0) color += 1;
	float fisheye = fmaxf(0, ((float)fx[FX_FISHEYE] + 100) / 100);
	float whirl = -(float)fx[FX_WHIRL] * (float)M_PI / 180;
	float pixelate = fabsf((float)fx[FX_PIXELATE]) / 10;
	float mosaic = roundf((fabsf((float)fx[FX_MOSAIC]) + 10) / 10); mosaic = clampf(mosaic, 1, 512);
	bool hasColor = fx[FX_COLOR] != 0, hasFish = fx[FX_FISHEYE] != 0, hasWhirl = fx[FX_WHIRL] != 0;
	bool hasPix = fx[FX_PIXELATE] != 0, hasMos = fx[FX_MOSAIC] != 0;
	for (int y = 0; y < h; y++) for (int x = 0; x < w; x++) {
		float u = (x + 0.5f) / w, v = (y + 0.5f) / h;
		if (hasMos) { u = u * mosaic; u -= floorf(u); v = v * mosaic; v -= floorf(v); }
		if (hasPix && pixelate > 0) {
			u = (floorf(u * w / pixelate) + 0.5f) * pixelate / w;
			v = (floorf(v * h / pixelate) + 0.5f) * pixelate / h;
		}
		if (hasWhirl) {
			float ox = u - 0.5f, oy = v - 0.5f, m = sqrtf(ox * ox + oy * oy);
			float wf = fmaxf(1 - m / 0.5f, 0), a = whirl * wf * wf, s = sinf(a), c = cosf(a);
			u = c * ox - s * oy + 0.5f; v = s * ox + c * oy + 0.5f;
		}
		if (hasFish) {
			float vx = (u - 0.5f) / 0.5f, vy = (v - 0.5f) / 0.5f, l = sqrtf(vx * vx + vy * vy);
			if (l > 0) {
				float r = powf(fminf(l, 1), fisheye) * fmaxf(1, l);
				u = 0.5f + r * (vx / l) * 0.5f; v = 0.5f + r * (vy / l) * 0.5f;
			}
		}
		int sx = (int)floorf(u * w), sy = (int)floorf(v * h);
		uint32_t p = 0;
		if (sx >= 0 && sy >= 0 && sx < w && sy < h) p = src[sy * w + sx];
		if (hasColor && (p >> 24)) {
			uint8_t *b = (uint8_t *)&p;
			float r = b[0] / 255.f, g = b[1] / 255.f, bl = b[2] / 255.f, hh, ss, vv;
			rgb2hsv(r, g, bl, &hh, &ss, &vv);
			if (vv < 0.055f) { hh = 0; ss = 1; vv = 0.055f; } else if (ss < 0.09f) { hh = 0; ss = 0.09f; }
			hh += color; hh -= floorf(hh);
			hsv2rgb(hh, ss, vv, &r, &g, &bl);
			b[0] = (uint8_t)(r * 255 + .5f); b[1] = (uint8_t)(g * 255 + .5f); b[2] = (uint8_t)(bl * 255 + .5f);
		}
		dst[y * w + x] = p;
	}
}

static bool needs_cpu_fx(Target *t) {
	return t->fx[FX_COLOR] != 0 || t->fx[FX_FISHEYE] != 0 || t->fx[FX_WHIRL] != 0 || t->fx[FX_PIXELATE] != 0 || t->fx[FX_MOSAIC] != 0;
}

void render_free_fx(Target *t) {
	FxCache *f = t->fxCache;
	if (!f) return;
	if (f->valid) C3D_TexDelete(&f->tex);
	free(f);
	t->fxCache = NULL;
}

static C2D_Image *fx_image(Target *t, Costume *c) {
	FxCache *f = t->fxCache;
	if (!f) { f = calloc(1, sizeof(FxCache)); t->fxCache = f; f->costume = -1; }
	float key[5] = { (float)t->fx[FX_COLOR], (float)t->fx[FX_FISHEYE], (float)t->fx[FX_WHIRL], (float)t->fx[FX_PIXELATE], (float)t->fx[FX_MOSAIC] };
	if (f->valid && f->costume == t->costume && !memcmp(key, f->key, sizeof key)) return &f->img;
	costume_ensure_pix(c);
	if (!c->pix) return &c->img;
	uint32_t *tmp = malloc((size_t)c->pw * c->ph * 4);
	fx_apply(c->pix, c->pw, c->ph, t->fx, tmp);
	if (f->valid) { C3D_TexDelete(&f->tex); f->valid = false; }
	if (tex_from_rgba(&f->tex, &f->sub, tmp, c->pw, c->ph)) {
		f->img.tex = &f->tex; f->img.subtex = &f->sub;
		f->valid = true; f->costume = t->costume; memcpy(f->key, key, sizeof key);
	}
	free(tmp);
	return f->valid ? &f->img : &c->img;
}

// ---------------------------------------------------------------- screens
// screen 0 top, 1 bottom: screen px = ox + x * s, py = oy - y * s
static void screen_xform(int screen, float *ox, float *oy, float *s) {
	if (CLASSIC) { *ox = screen ? 160 : 200; *oy = 120; *s = 2.0f / 3.0f; }
	else { *ox = screen ? 160 : 200; *oy = screen ? 0 : 240; *s = 1; }
}

static void draw_target(Target *t, float ox, float oy, float sc, float shift) {
	Sprite *s = t->spr;
	if (t->costume < 0 || t->costume >= s->ncostumes) return;
	Costume *c = &s->costumes[t->costume];
	costume_ensure(c);
	if (!c->loaded) return;
	C2D_Image *img = needs_cpu_fx(t) ? fx_image(t, c) : &c->img;
	float k = (float)(t->size / 100.0) * sc;
	float w = c->w * k, h = c->h * k;
	float angle = 0; bool flip = false;
	if (!s->isStage) {
		if (t->rotStyle == ROT_ALL) angle = (float)(t->dir - 90) * (float)M_PI / 180;
		else if (t->rotStyle == ROT_LR) flip = t->dir < 0;
	}
	C2D_DrawParams p;
	p.pos.x = ox + (float)t->x * sc + shift; p.pos.y = oy - (float)t->y * sc;
	p.pos.w = flip ? -w : w; p.pos.h = h;
	p.center.x = (flip ? (c->w - c->cx) : c->cx) * k; p.center.y = c->cy * k;
	p.depth = 0.5f; p.angle = angle;
	float alpha = 1 - clampf((float)t->fx[FX_GHOST], 0, 100) / 100;
	if (alpha <= 0) return;
	C2D_ImageTint tint;
	C2D_AlphaImageTint(&tint, alpha);
	C2D_DrawImage(*img, &p, &tint);
	float br = clampf((float)t->fx[FX_BRIGHTNESS], -100, 100) / 100;
	if (br != 0) {
		C2D_Flush();
		if (br > 0) C3D_AlphaBlend(GPU_BLEND_ADD, GPU_BLEND_ADD, GPU_SRC_ALPHA, GPU_ONE, GPU_ZERO, GPU_ONE);
		else C3D_AlphaBlend(GPU_BLEND_REVERSE_SUBTRACT, GPU_BLEND_ADD, GPU_SRC_ALPHA, GPU_ONE, GPU_ZERO, GPU_ONE);
		C2D_PlainImageTint(&tint, C2D_Color32f(1, 1, 1, fabsf(br) * alpha), 1.0f);
		C2D_DrawImage(*img, &p, &tint);
		C2D_Flush();
		C3D_AlphaBlend(GPU_BLEND_ADD, GPU_BLEND_ADD, GPU_SRC_ALPHA, GPU_ONE_MINUS_SRC_ALPHA, GPU_ONE, GPU_ONE_MINUS_SRC_ALPHA);
	}
}

// ---------------------------------------------------------------- text
static float glyph_w(uint32_t cp, float scale) {
	int gi = fontGlyphIndexFromCodePoint(s_font, cp);
	charWidthInfo_s *cw = fontGetCharWidthInfo(s_font, gi);
	return cw ? cw->charWidth * scale : 8 * scale;
}
static int utf8_next(const char *s, uint32_t *cp) {
	const unsigned char *u = (const unsigned char *)s;
	if (u[0] < 0x80) { *cp = u[0]; return 1; }
	if ((u[0] & 0xE0) == 0xC0 && u[1]) { *cp = ((u[0] & 0x1F) << 6) | (u[1] & 0x3F); return 2; }
	if ((u[0] & 0xF0) == 0xE0 && u[1] && u[2]) { *cp = ((u[0] & 0x0F) << 12) | ((u[1] & 0x3F) << 6) | (u[2] & 0x3F); return 3; }
	if (u[1] && u[2] && u[3]) { *cp = ((u[0] & 0x07) << 18) | ((u[1] & 0x3F) << 12) | ((u[2] & 0x3F) << 6) | (u[3] & 0x3F); return 4; }
	*cp = '?'; return 1;
}
float text_width(const char *s, int n, float scale) {
	float w = 0;
	for (int i = 0; i < n;) { uint32_t cp; i += utf8_next(s + i, &cp); w += glyph_w(cp, scale); }
	return w;
}
void text_draw(const char *s, int n, float x, float y, float scale, u32 color) {
	char tmp[512];
	if (n > 511) n = 511;
	memcpy(tmp, s, n); tmp[n] = 0;
	C2D_Text t;
	C2D_TextFontParse(&t, NULL, s_tb, tmp);
	C2D_DrawText(&t, C2D_WithColor, x, y, 0.6f, scale, scale, color);
}
// Word-wraps into lines; returns the count. starts/lens get byte ranges.
static int text_wrap(const char *s, float maxw, float scale, int *starts, int *lens, int maxLines) {
	int n = (int)strlen(s), lines = 0, i = 0;
	while (i < n && lines < maxLines) {
		int lineStart = i, lastBreak = -1; float w = 0;
		while (i < n && s[i] != '\n') {
			uint32_t cp; int adv = utf8_next(s + i, &cp);
			float gw = glyph_w(cp, scale);
			if (w + gw > maxw && i > lineStart) break;
			if (cp == ' ') lastBreak = i;
			w += gw; i += adv;
		}
		int end = i;
		if (i < n && s[i] != '\n' && lastBreak > lineStart) { end = lastBreak; i = lastBreak + 1; }
		else if (i < n && s[i] == '\n') i++;
		starts[lines] = lineStart; lens[lines] = end - lineStart; lines++;
	}
	return lines;
}

static void rrect(float x, float y, float w, float h, float r, u32 col) {
	if (r * 2 > h) r = h / 2;
	if (r * 2 > w) r = w / 2;
	C2D_DrawRectSolid(x + r, y, 0.6f, w - 2 * r, h, col);
	C2D_DrawRectSolid(x, y + r, 0.6f, r, h - 2 * r, col);
	C2D_DrawRectSolid(x + w - r, y + r, 0.6f, r, h - 2 * r, col);
	C2D_DrawCircleSolid(x + r, y + r, 0.6f, r, col);
	C2D_DrawCircleSolid(x + w - r, y + r, 0.6f, r, col);
	C2D_DrawCircleSolid(x + r, y + h - r, 0.6f, r, col);
	C2D_DrawCircleSolid(x + w - r, y + h - r, 0.6f, r, col);
}

// ---------------------------------------------------------------- bubbles
static void draw_bubble(Target *t, int screen, float ox, float oy, float sc, float shift) {
	if (!t->bubble || !t->bubbleKind || !t->visible || !t->bubble->len) return;
	Rect b;
	if (!target_bounds(t, &b)) return;
	// two-screen stage: the bubble lives on the sprite's own screen only
	if (!(P.flags & PF_CLASSIC) && (screen ? t->y >= 0 : t->y < 0)) return;
	const float scale = 0.42f, maxw = 150, pad = 6, lh = 13;
	int st[8], ln[8];
	int lines = text_wrap(t->bubble->s, maxw, scale, st, ln, 8);
	float tw = 0;
	for (int i = 0; i < lines; i++) { float w = text_width(t->bubble->s + st[i], ln[i], scale); if (w > tw) tw = w; }
	float bw = tw + pad * 2, bh = lines * lh + pad * 2 - 2;
	if (bw < 40) bw = 40;
	float sw = screen ? 320 : 400, shh = 240;
	float x = ox + b.r * sc + shift, y = oy - b.t * sc - bh - 10;
	bool left = false;
	if (x + bw > sw) { x = ox + b.l * sc - bw + shift; left = true; }
	if (x < 0) x = 0;
	if (x + bw > sw) x = sw - bw;
	if (y < 0) y = 0;
	if (y + bh > shh) y = shh - bh;
	u32 border = C2D_Color32(0xa6, 0xa6, 0xa6, 255), fill = C2D_Color32(255, 255, 255, 255);
	rrect(x - 1, y - 1, bw + 2, bh + 2, 9, border);
	rrect(x, y, bw, bh, 8, fill);
	if (t->bubbleKind == 1) {
		float tx = left ? x + bw - 18 : x + 12;
		C2D_DrawTriangle(tx, y + bh - 1, border, tx + 8, y + bh - 1, border, left ? tx + 12 : tx - 4, y + bh + 9, border, 0.6f);
		C2D_DrawTriangle(tx + 1, y + bh - 2, fill, tx + 7, y + bh - 2, fill, left ? tx + 10 : tx - 2, y + bh + 7, fill, 0.6f);
	} else {
		float cx = left ? x + bw - 14 : x + 14;
		C2D_DrawCircleSolid(cx, y + bh + 4, 0.6f, 3.5f, border); C2D_DrawCircleSolid(cx, y + bh + 4, 0.6f, 2.5f, fill);
		C2D_DrawCircleSolid(cx + (left ? 4 : -4), y + bh + 10, 0.6f, 2, border);
	}
	for (int i = 0; i < lines; i++) text_draw(t->bubble->s + st[i], ln[i], x + pad, y + pad - 3 + i * lh, scale, C2D_Color32(0x57, 0x5e, 0x75, 255));
}

// ---------------------------------------------------------------- monitors
void render_monitor_show(Thr *th, uint16_t ref, bool isList, bool show) {
	int target = (ref & 0x8000) ? -1 : -2;
	int idx = ref & 0x7FFF;
	for (int i = 0; i < P.nmonitors; i++) {
		Monitor *m = &P.monitors[i];
		if ((m->kind == 1) != isList || m->index != idx) continue;
		if (target == -1 && m->target != -1) continue;
		if (target == -2) {
			if (m->target < 0) continue;
			// sprite-local: monitors belong to the sprite's original
			Target *orig = th->t->original ? th->t->original : th->t;
			if (strcmp(P.sprites[m->target].name->s, orig->spr->name->s)) continue;
		}
		m->visible = show; s_monDirty = true; return;
	}
}

static Target *monitor_owner(Monitor *m) {
	extern Target *vm_original_of_sprite(int si);
	return m->target < 0 ? g_stage : vm_original_of_sprite(m->target);
}

static void draw_monitors(int screen, float sc) {
	char nb[48];
	for (int i = 0; i < P.nmonitors; i++) {
		Monitor *m = &P.monitors[i];
		if (!m->visible) continue;
		Target *own = monitor_owner(m);
		if (!own) continue;
		// monitor position: stage pixels from the top-left
		float x, y;
		if (CLASSIC) { x = m->x * sc + (screen ? 0 : 40); y = m->y * sc; }
		else {
			if (screen == 0 && m->y >= 240) continue;
			if (screen == 1 && m->y < 240) continue;
			x = screen ? m->x - 40 : m->x; y = screen ? m->y - 240 : m->y;
			if (x < 0) x = 0;   // the bottom screen is narrower: keep the monitor on it
		}
		const float sw = CLASSIC ? 400 : (screen ? 320 : 400);
		const float scale = 0.4f;
		u32 orange = C2D_Color32(0xff, 0x8c, 0x1a, 255), white = C2D_Color32(255, 255, 255, 255);
		u32 bg = C2D_Color32(0xe6, 0xf0, 0xff, 255), edge = C2D_Color32(0xc4, 0xcc, 0xd9, 255), dark = C2D_Color32(0x57, 0x5e, 0x75, 255);
		if (m->kind == 0) {
			if (m->index >= own->spr->nvars) continue;
			const char *val = v_cstrtmp(own->vars[m->index], nb, sizeof nb);
			int vl = (int)strlen(val); if (vl > 40) vl = 40;
			float vw = text_width(val, vl, scale) + 8; if (vw < 30) vw = 30;
			if (m->mode == 1) {
				if (x + vw + 4 > sw) x = fmaxf(0, sw - vw - 4);
				rrect(x, y, vw + 4, 18, 4, orange);
				text_draw(val, vl, x + (vw + 4 - text_width(val, vl, scale)) / 2, y + 1, scale, white);
			} else {
				const char *lab = m->label->s; int ll = m->label->len;
				float lw = text_width(lab, ll, scale);
				float w = lw + vw + 14;
				if (x + w > sw) x = fmaxf(0, sw - w);
				rrect(x - 1, y - 1, w + 2, 20, 4, edge);
				rrect(x, y, w, 18, 4, bg);
				text_draw(lab, ll, x + 5, y + 2, scale, dark);
				rrect(x + lw + 9, y + 2, vw, 14, 4, orange);
				text_draw(val, vl, x + lw + 9 + (vw - text_width(val, vl, scale)) / 2, y + 1, scale, white);
			}
		} else {
			if (m->index >= own->spr->nlists) continue;
			List *l = &own->lists[m->index];
			float w = m->w > 0 ? m->w * (CLASSIC ? sc : 1) : 100, h = m->h > 0 ? m->h * (CLASSIC ? sc : 1) : 120;
			if (w > sw) w = sw;
			if (x + w > sw) x = fmaxf(0, sw - w);
			rrect(x - 1, y - 1, w + 2, h + 2, 4, edge);
			rrect(x, y, w, h, 4, bg);
			text_draw(m->label->s, m->label->len, x + 4, y + 1, scale, dark);
			int rows = (int)((h - 34) / 15);
			for (int r = 0; r < rows && r < l->len; r++) {
				float ry = y + 16 + r * 15;
				snprintf(nb, sizeof nb, "%d", r + 1);
				text_draw(nb, (int)strlen(nb), x + 3, ry, 0.35f, dark);
				C2D_DrawRectSolid(x + 18, ry, 0.6f, w - 22, 13, orange);
				char ib[48];
				const char *it = v_cstrtmp(l->items[r], ib, sizeof ib);
				int il = (int)strlen(it);
				while (il > 0 && text_width(it, il, 0.35f) > w - 26) il--;
				text_draw(it, il, x + 21, ry, 0.35f, white);
			}
			snprintf(nb, sizeof nb, "length %d", l->len);
			text_draw(nb, (int)strlen(nb), x + 4, y + h - 15, 0.35f, dark);
		}
	}
	s_monDirty = false;
}

// ---------------------------------------------------------------- pen
static PenOp *pen_push(void) {
	if (s_npenq == s_penqCap) { s_penqCap = s_penqCap ? s_penqCap * 2 : 256; s_penq = realloc(s_penq, sizeof(PenOp) * s_penqCap); }
	PenOp *o = &s_penq[s_npenq++];
	memset(o, 0, sizeof *o);
	return o;
}
static u32 pen_color(Target *t) {
	float r, g, b;
	hsv2rgb(fmodf((float)t->penH / 100, 1), clampf((float)t->penS / 100, 0, 1), clampf((float)t->penV / 100, 0, 1), &r, &g, &b);
	float a = 1 - clampf((float)t->penT / 100, 0, 1);
	return C2D_Color32f(r, g, b, a);
}
void pen_line(Target *t, double x0, double y0, double x1, double y1) {
	PenOp *o = pen_push();
	o->kind = 0; o->layer = t->penTop; o->x0 = x0; o->y0 = y0; o->x1 = x1; o->y1 = y1; o->w = (float)t->penSize; o->color = pen_color(t);
	if (t->penTop) vm_toppen_make();
	g_redraw = true;
}
void pen_stamp(Target *t) {
	PenOp *o = pen_push();
	o->kind = 1; o->layer = t->penTop; o->snap = *t; o->snap.fxCache = NULL;
	// effects that need a CPU texture are baked at flush time from the snapshot's values
	if (t->penTop) vm_toppen_make();
	g_redraw = true;
}
// mask: 1 normal layer, 2 top layer, 3 both (erase all)
void pen_clear_layers(int mask) {
	// queued drawing on a layer being cleared will never show: drop it, so a layer's clear always comes before
	// that layer's remaining ops
	int n = 0;
	for (int k = 0; k < s_npenq; k++) {
		PenOp *o = &s_penq[k];
		bool drop = o->kind == 2 ? (o->layer & ~mask) == 0 : ((mask >> o->layer) & 1);
		if (!drop) s_penq[n++] = *o;
	}
	s_npenq = n;
	PenOp *o = pen_push(); o->kind = 2; o->layer = (uint8_t)mask;
	g_redraw = true;
}
void pen_clear(void) { pen_clear_layers(3); }

static void pen_flush(void) {
	if (!s_npenq && !s_penClearPending[0] && !s_penClearPending[1]) return;
	if (g_topPenAt >= 0) pen_make_layer(1);
	for (int L = 0; L < 2; L++) {
		if (!s_penMade[L] || !s_penClearPending[L]) continue;
		for (int li = 0; li < s_npen; li++) C3D_RenderTargetClear(s_penTgt[L][li], C3D_CLEAR_ALL, 0, 0);
		s_penClearPending[L] = false;
	}
	// how many ops fit in this frame's budget
	int limit = 6000, done = 0, i = 0;
	for (; i < s_npenq && done < limit; i++) {
		PenOp *o = &s_penq[i];
		// a stamp binds its own texture (more GPU commands), so it counts for more
		done += o->kind == 2 ? 0 : o->kind == 1 ? 20 : o->w > 1.5f ? 3 : 1;
	}
	for (int L = 0; L < 2; L++) {
		if (!s_penMade[L]) continue;
		// the top layer's drawing lands on the normal layer when there was no memory for it
		bool clr = false, any = false;
		for (int k = 0; k < i; k++) {
			PenOp *o = &s_penq[k];
			int ol = s_penMade[o->layer] ? o->layer : 0;
			if (o->kind == 2) { if ((o->layer >> L) & 1) clr = true; }
			else if (ol == L) any = true;
		}
		if (clr) for (int li = 0; li < s_npen; li++) C3D_RenderTargetClear(s_penTgt[L][li], C3D_CLEAR_ALL, 0, 0);
		if (!any) continue;
		// one scene per layer and screen: switching render targets for every op (as before) overflowed the GPU
		// command buffer when thousands of lines came in one frame, and the player panicked
		for (int li = 0; li < s_npen; li++) {
			C2D_SceneBegin(s_penTgt[L][li]);
			// pen layer px = ox + x, py = oy - y (stage scale 1)
			float ox, oy;
			if (CLASSIC) { ox = 240; oy = 180; } else { ox = li ? 160 : 200; oy = li ? 0 : 240; }
			for (int k = 0; k < i; k++) {
				PenOp *o = &s_penq[k];
				if (o->kind == 2 || (s_penMade[o->layer] ? o->layer : 0) != L) continue;
				if (o->kind == 0 && !CLASSIC) {
					// skip lines that don't reach this screen
					float r = o->w / 2 + 2, lo = fminf(o->y0, o->y1) - r, hi = fmaxf(o->y0, o->y1) + r;
					if (li == 0 ? hi < 0 : lo > 0) continue;
				}
				if (o->kind == 0) {
					// + 0.5: a stage point sits in the middle of its pixel, so 1-pixel lines on the screen edges still show
					float ax = ox + o->x0 + 0.5f, ay = oy - o->y0 + 0.5f, bx = ox + o->x1 + 0.5f, by = oy - o->y1 + 0.5f, w = o->w;
					if (fabsf(ax - bx) < 0.01f && fabsf(ay - by) < 0.01f) {
						C2D_DrawCircleSolid(ax, ay, 0.5f, fmaxf(w / 2, 0.5f), o->color);
					} else {
						C2D_DrawLine(ax, ay, o->color, bx, by, o->color, fmaxf(w, 1), 0.5f);
						if (w > 1.5f) { C2D_DrawCircleSolid(ax, ay, 0.5f, w / 2, o->color); C2D_DrawCircleSolid(bx, by, 0.5f, w / 2, o->color); }
					}
				} else {
					draw_target(&o->snap, ox, oy, 1, 0);
				}
			}
		}
	}
	// keep what didn't fit for the next frame
	for (int k = 0; k < i; k++) if (s_penq[k].kind == 1) render_free_fx(&s_penq[k].snap);
	memmove(s_penq, s_penq + i, (s_npenq - i) * sizeof(PenOp));
	s_npenq -= i;
}

uint32_t pen_pixel(int layer, double x, double y) {
	if (!s_penMade[layer]) return 0;
	int li, px, py;
	if (CLASSIC) { li = 0; px = (int)floor(240 + x); py = (int)floor(180 - y); if (px < 0 || py < 0 || px >= 480 || py >= 360) return 0; }
	else if (y >= 0) { li = 0; px = (int)floor(200 + x); py = (int)floor(240 - y); if (px < 0 || py < 0 || px >= 400 || py >= 240) return 0; }
	else { li = 1; px = (int)floor(160 + x); py = (int)floor(-y); if (px < 0 || py < 0 || px >= 320 || py >= 240) return 0; }
	// rendered rows sit in the texture top-down (measured: reading height-1-py, as before, missed every pen
	// line by the texture's spare rows and never found pen on the touch screen)
	return tex_get_pixel(&s_penTex[layer][li], px, py);
}

static void draw_pen_layer(int layer, int screen, float shift) {
	if (!s_penMade[layer]) return;
	if (CLASSIC) {
		static Tex3DS_SubTexture sub = { 480, 360, 0, 1, 480.0f / 512, 1 - 360.0f / 512 };
		C2D_Image img = { &s_penTex[layer][0], &sub };
		C2D_DrawImageAt(img, (screen ? 0 : 40) + shift, 0, 0.5f, NULL, 2.0f / 3, 2.0f / 3);
	} else {
		static Tex3DS_SubTexture sub0 = { 400, 240, 0, 1, 400.0f / 512, 1 - 240.0f / 256 };
		static Tex3DS_SubTexture sub1 = { 320, 240, 0, 1, 320.0f / 512, 1 - 240.0f / 256 };
		C2D_Image img = { &s_penTex[layer][screen], screen ? &sub1 : &sub0 };
		C2D_DrawImageAt(img, shift, 0, 0.5f, NULL, 1, 1);
	}
}

// ---------------------------------------------------------------- camera
void render_camera_frame(int screen, const uint16_t *rgb565, int w, int h) {
	if (!rgb565) { s_camOn[screen] = false; return; }
	if (!s_camInit) {
		C3D_TexInit(&s_camTex, 512, 256, GPU_RGB565);
		C3D_TexSetFilter(&s_camTex, GPU_LINEAR, GPU_LINEAR);
		s_camInit = true;
	}
	tex_swizzle_565(&s_camTex, rgb565, w, h);
	s_camSub.width = w; s_camSub.height = h; s_camSub.left = 0; s_camSub.top = 1;
	s_camSub.right = (float)w / 512; s_camSub.bottom = 1 - (float)h / 256;
	s_camImg.tex = &s_camTex; s_camImg.subtex = &s_camSub;
	s_camOn[screen] = true;
}

// ---------------------------------------------------------------- frame
static void draw_screen(int screen, float shift3d) {
	float ox, oy, sc;
	screen_xform(screen, &ox, &oy, &sc);
	float sw = screen ? 320 : 400;
	if (CLASSIC) C2D_DrawRectSolid(screen ? 0 : 40, 0, 0.1f, 320, 240, C2D_Color32(255, 255, 255, 255));
	float ss = (float)g_stage->depth * shift3d;
	draw_target(g_stage, ox, oy, sc, ss);
	if (s_camOn[screen]) {
		float k = fminf(sw / s_camSub.width, 240.0f / s_camSub.height);
		C2D_DrawImageAt(s_camImg, (sw - s_camSub.width * k) / 2 + ss, (240 - s_camSub.height * k) / 2, 0.5f, NULL, k, k);
	}
	draw_pen_layer(0, screen, ss);
	for (int i = 0; i <= g_ntargets; i++) {
		// the top pen layer sits among the sprites (at the screen's depth)
		if (i == g_topPenAt) draw_pen_layer(1, screen, 0);
		if (i == g_ntargets) break;
		Target *t = g_targets[i];
		if (!t->visible || !t->alive) continue;
		Rect b;
		if (!CLASSIC && target_bounds(t, &b)) {
			if (screen == 0 && b.t < 0) continue;
			if (screen == 1 && b.b > 0) continue;
		}
		draw_target(t, ox, oy, sc, (float)t->depth * shift3d);
	}
	for (int i = 0; i < g_ntargets; i++) draw_bubble(g_targets[i], screen, ox, oy, sc, (float)g_targets[i]->depth * shift3d);
	draw_monitors(screen, sc);
	if (CLASSIC) {
		u32 k = C2D_Color32(0, 0, 0, 255);
		if (!screen) { C2D_DrawRectSolid(0, 0, 0.9f, 40, 240, k); C2D_DrawRectSolid(360, 0, 0.9f, 40, 240, k); }
	}
}

bool render_screen_on(int screen) { return s_backlight[screen]; }
// gsp::Lcd takes ONE connection at a time, and the HOME Menu needs it the moment it takes over: holding it
// open froze every game on HOME (the HOME Menu waited forever for it). So it's opened only for each change.
static void backlight_apply(int screen, bool on) {
	if (R_FAILED(gspLcdInit())) return;
	if (on) GSPLCD_PowerOnBacklight(screen ? GSPLCD_SCREEN_BOTTOM : GSPLCD_SCREEN_TOP);
	else GSPLCD_PowerOffBacklight(screen ? GSPLCD_SCREEN_BOTTOM : GSPLCD_SCREEN_TOP);
	gspLcdExit();
}
void render_set_backlight(int screen, bool on) {
	s_backlight[screen] = on;
	backlight_apply(screen, on);
}
// going HOME: both screens lit for the HOME Menu; back in the game: the game's own choice again
void render_backlights_for_home(bool leaving) {
	for (int i = 0; i < 2; i++) if (!s_backlight[i]) backlight_apply(i, leaving);
}

void render_frame(void) {
	C2D_TextBufClear(s_tb);
	float slider = osGet3DSliderState();
	C3D_FrameBegin(C3D_FRAME_SYNCDRAW);
	pen_flush();
	u32 clear = CLASSIC ? C2D_Color32(0, 0, 0, 255) : C2D_Color32(255, 255, 255, 255);
	C2D_TargetClear(s_topL, clear);
	C2D_SceneBegin(s_topL);
	draw_screen(0, slider * 0.5f);
	if (slider > 0) {
		C2D_TargetClear(s_topR, clear);
		C2D_SceneBegin(s_topR);
		draw_screen(0, -slider * 0.5f);
	}
	C2D_TargetClear(s_bot, clear);
	C2D_SceneBegin(s_bot);
	if (!CLASSIC || (P.flags & PF_CLASSIC_MIRROR)) draw_screen(1, 0);
	input_draw_overlay();
	C3D_FrameEnd(0);
}
