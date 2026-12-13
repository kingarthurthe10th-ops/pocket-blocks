// 3DS system features for the 3DS blocks: user name, battery, steps, saving, cameras.
#include "n3ds.h"
#include "render.h"
#include "texutil.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <malloc.h>

static char s_user[40];
static bool s_cfg, s_ptm;

void n3ds_init(void) {
	s_cfg = R_SUCCEEDED(cfguInit());
	s_ptm = R_SUCCEEDED(ptmuInit());
}
void n3ds_exit(void) {
	cam_stop();
	if (s_cfg) cfguExit();
	if (s_ptm) ptmuExit();
}

const char *n3ds_username(void) {
	if (s_user[0]) return s_user;
	snprintf(s_user, sizeof s_user, "Player");
	if (!s_cfg) return s_user;
	u16 name[0x1C / 2 + 1] = { 0 };
	if (R_SUCCEEDED(CFGU_GetConfigInfoBlk2(0x1C, 0x000A0000, (u8 *)name))) {
		int o = 0;
		for (int i = 0; i < 10 && name[i] && o < 36; i++) {
			u16 c = name[i];
			if (c < 0x80) s_user[o++] = c;
			else if (c < 0x800) { s_user[o++] = 0xC0 | (c >> 6); s_user[o++] = 0x80 | (c & 63); }
			else { s_user[o++] = 0xE0 | (c >> 12); s_user[o++] = 0x80 | ((c >> 6) & 63); s_user[o++] = 0x80 | (c & 63); }
		}
		s_user[o] = 0;
		if (!o) snprintf(s_user, sizeof s_user, "Player");
	}
	return s_user;
}

int n3ds_battery(void) { u8 l = 0; if (s_ptm) PTMU_GetBatteryLevel(&l); return l > 5 ? 100 : l * 20; }
bool n3ds_charging(void) { u8 c = 0; if (s_ptm) PTMU_GetBatteryChargeState(&c); return c; }
int n3ds_steps(void) { u32 s = 0; if (s_ptm) PTMU_GetTotalStepCount(&s); return (int)s; }
bool n3ds_headphones(void) { bool h = false; DSP_GetHeadphoneStatus(&h); return h; }
bool n3ds_is_new(void) { bool n = false; APT_CheckNew3DS(&n); return n; }

// ---------------------------------------------------------------- save data: key=value lines, one file per game
static void save_path(char *out, int n) {
	char safe[64]; int o = 0;
	for (const char *p = P.title ? P.title->s : "game"; *p && o < 60; p++) {
		char c = *p;
		safe[o++] = (c == '/' || c == '\\' || c == ':' || c == '*' || c == '?' || c == '"' || c == '<' || c == '>' || c == '|') ? '_' : c;
	}
	safe[o] = 0;
	if (!o) snprintf(safe, sizeof safe, "game");
	mkdir("sdmc:/3ds", 0777);
	mkdir("sdmc:/3ds/PocketBlocks", 0777);
	char dir[128]; snprintf(dir, sizeof dir, "sdmc:/3ds/PocketBlocks/%s", safe);
	mkdir(dir, 0777);
	snprintf(out, n, "%s/save.txt", dir);
}

typedef struct { char *k, *v; } KV;
static KV *s_kv; static int s_nkv; static bool s_loaded;

static void kv_load(void) {
	if (s_loaded) return;
	s_loaded = true;
	char path[160]; save_path(path, sizeof path);
	FILE *f = fopen(path, "rb");
	if (!f) return;
	static char line[8192];
	while (fgets(line, sizeof line, f)) {
		char *eq = strchr(line, '=');
		if (!eq) continue;
		*eq = 0;
		char *v = eq + 1; int vl = (int)strlen(v);
		while (vl && (v[vl - 1] == '\n' || v[vl - 1] == '\r')) v[--vl] = 0;
		// \n and \\ are escaped
		char *w = v;
		for (char *r = v; *r; r++) { if (*r == '\\' && r[1] == 'n') { *w++ = '\n'; r++; } else if (*r == '\\' && r[1] == '\\') { *w++ = '\\'; r++; } else *w++ = *r; }
		*w = 0;
		s_kv = realloc(s_kv, sizeof(KV) * (s_nkv + 1));
		s_kv[s_nkv].k = strdup(line); s_kv[s_nkv].v = strdup(v); s_nkv++;
	}
	fclose(f);
}
static void kv_write(void) {
	char path[160]; save_path(path, sizeof path);
	FILE *f = fopen(path, "wb");
	if (!f) return;
	for (int i = 0; i < s_nkv; i++) {
		fputs(s_kv[i].k, f); fputc('=', f);
		for (const char *p = s_kv[i].v; *p; p++) { if (*p == '\n') fputs("\\n", f); else if (*p == '\\') fputs("\\\\", f); else fputc(*p, f); }
		fputc('\n', f);
	}
	fclose(f);
}
void n3ds_save(const char *key, const char *val) {
	kv_load();
	char k[128]; int o = 0;
	for (const char *p = key; *p && o < 127; p++) k[o++] = (*p == '=' || *p == '\n') ? '_' : *p;
	k[o] = 0;
	for (int i = 0; i < s_nkv; i++) if (!strcmp(s_kv[i].k, k)) { free(s_kv[i].v); s_kv[i].v = strdup(val); kv_write(); return; }
	s_kv = realloc(s_kv, sizeof(KV) * (s_nkv + 1));
	s_kv[s_nkv].k = strdup(k); s_kv[s_nkv].v = strdup(val); s_nkv++;
	kv_write();
}
const char *n3ds_load(const char *key) {
	kv_load();
	for (int i = 0; i < s_nkv; i++) if (!strcmp(s_kv[i].k, key)) return s_kv[i].v;
	return "";
}

// ---------------------------------------------------------------- cameras
#define CW 400
#define CH 240
static bool s_camOn; static u32 s_camSel; static int s_camScreen = -1;
static u16 *s_camBuf; static Handle s_camEvent; static u32 s_camXfer;
static bool s_frameReady; static u64 s_camStarted;

static u32 cam_select(const char *which) {
	if (!strcasecmp(which, "inner") || !strcasecmp(which, "front") || !strcasecmp(which, "selfie")) return SELECT_IN1;
	if (!strcasecmp(which, "outer right")) return SELECT_OUT2;
	return SELECT_OUT1;
}

static bool cam_start(u32 sel) {
	if (s_camOn && s_camSel == sel) return true;
	cam_stop();
	if (R_FAILED(camInit())) return false;
	s_camSel = sel;
	CAMU_SetSize(sel, SIZE_CTR_TOP_LCD, CONTEXT_A);
	CAMU_SetOutputFormat(sel, OUTPUT_RGB_565, CONTEXT_A);
	CAMU_SetFrameRate(sel, FRAME_RATE_15);
	CAMU_SetNoiseFilter(sel, true);
	CAMU_SetAutoExposure(sel, true);
	CAMU_SetAutoWhiteBalance(sel, true);
	CAMU_SetTrimming(PORT_CAM1, false);
	CAMU_GetMaxBytes(&s_camXfer, CW, CH);
	CAMU_SetTransferBytes(PORT_BOTH, s_camXfer, CW, CH);
	CAMU_Activate(sel);
	if (!s_camBuf) s_camBuf = memalign(0x80, CW * CH * 2);
	u32 port = sel == SELECT_IN1 ? PORT_CAM1 : (sel == SELECT_OUT2 ? PORT_CAM2 : PORT_CAM1);
	CAMU_ClearBuffer(port);
	CAMU_StartCapture(port);
	CAMU_SetReceiving(&s_camEvent, s_camBuf, port, CW * CH * 2, (s16)s_camXfer);
	s_camOn = true; s_frameReady = false;
	s_camStarted = svcGetSystemTick();
	return true;
}

void cam_stop(void) {
	if (!s_camOn) return;
	CAMU_StopCapture(PORT_BOTH);
	CAMU_Activate(SELECT_NONE);
	if (s_camEvent) { svcCloseHandle(s_camEvent); s_camEvent = 0; }
	camExit();
	s_camOn = false;
	if (s_camScreen >= 0) render_camera_frame(s_camScreen, NULL, 0, 0);
	s_camScreen = -1;
}

// going HOME: the camera is handed back (the HOME Menu's camera needs it); back in the game it starts again
void cam_home(bool leaving) {
	static bool wasOn; static u32 sel; static int screen = -1;
	if (leaving) {
		wasOn = s_camOn; sel = s_camSel; screen = s_camScreen;
		cam_stop();
	} else if (wasOn) {
		wasOn = false;
		if (cam_start(sel)) s_camScreen = screen;
	}
}

void cam_update(void) {
	if (!s_camOn || !s_camEvent) return;
	if (svcWaitSynchronization(s_camEvent, 0) != 0) return;
	svcCloseHandle(s_camEvent); s_camEvent = 0;
	s_frameReady = true;
	if (s_camScreen >= 0) render_camera_frame(s_camScreen, s_camBuf, CW, CH);
	u32 port = s_camSel == SELECT_OUT2 ? PORT_CAM2 : PORT_CAM1;
	CAMU_SetReceiving(&s_camEvent, s_camBuf, port, CW * CH * 2, (s16)s_camXfer);
}

void n3ds_camera_show(const char *which, int screen) {
	if (!strcasecmp(which, "off")) { cam_stop(); return; }
	if (!cam_start(cam_select(which))) return;
	if (s_camScreen >= 0 && s_camScreen != screen) render_camera_frame(s_camScreen, NULL, 0, 0);
	s_camScreen = screen;
}

// Takes a photo into the sprite's costume "photo". Returns true when done.
bool n3ds_take_photo(Target *t, const char *which, BlockState *bs) {
	if (!bs->active) {
		bs->active = 1;
		bs->i = s_camOn && s_camSel == cam_select(which);
		if (!cam_start(cam_select(which))) return true;
		s_frameReady = false;
		bs->t0 = vm_now();
		return false;
	}
	cam_update();
	// let auto-exposure settle on a fresh start
	if (!s_frameReady || (!bs->i && vm_now() - bs->t0 < 0.8)) { if (vm_now() - bs->t0 < 5) { if (s_frameReady) s_frameReady = false; return false; } return true; }
	uint32_t *rgba = malloc(CW * CH * 4);
	for (int i = 0; i < CW * CH; i++) {
		u16 p = s_camBuf[i];
		uint8_t r = ((p >> 11) & 31) * 255 / 31, g = ((p >> 5) & 63) * 255 / 63, b = (p & 31) * 255 / 31;
		rgba[i] = r | (g << 8) | (b << 16) | 0xFF000000u;
	}
	Sprite *s = t->spr;
	int idx = -1;
	for (int i = 0; i < s->ncostumes; i++) if (!strcmp(s->costumes[i].name->s, "photo")) idx = i;
	if (idx < 0) {
		s->costumes = realloc(s->costumes, sizeof(Costume) * (s->ncostumes + 1));
		idx = s->ncostumes++;
		memset(&s->costumes[idx], 0, sizeof(Costume));
		s->costumes[idx].name = str_perm("photo", 5);
	} else {
		Costume *c = &s->costumes[idx];
		if (c->loaded) C3D_TexDelete(&c->tex);
		free(c->pix);
	}
	Costume *c = &s->costumes[idx];
	c->file = -1;
	c->w = CW; c->h = CH; c->cx = CW / 2.0f; c->cy = CH / 2.0f;
	if (tex_from_rgba(&c->tex, &c->sub, rgba, CW, CH)) { c->img.tex = &c->tex; c->img.subtex = &c->sub; c->loaded = true; }
	c->pix = rgba; c->pw = CW; c->ph = CH;
	target_set_costume(t, idx);
	if (!bs->i && s_camScreen < 0) cam_stop();
	return true;
}
