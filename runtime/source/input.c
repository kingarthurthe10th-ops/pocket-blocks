// Buttons, touch (the mouse), motion sensors, microphone and the pause menu.
#include "input.h"
#include "render.h"
#include "audio.h"
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <math.h>
#include <malloc.h>

static uint32_t s_held, s_down, s_up;
static touchPosition s_touch;
static bool s_touching, s_wasTouching;
static double s_mx, s_my;
static circlePosition s_cpad, s_cstick;
static accelVector s_acc; static angularRate s_gyro; static float s_gyroCoef = 14.375f;
static double s_keyHoldT[64], s_keyRepeatT[64];
static Target *s_drag; static double s_dragDX, s_dragDY, s_downX, s_downY; static bool s_dragMoved;
static Target *s_clickTarget;
static double s_lastShake;
static int s_paused; static int s_pauseSel;
static bool s_irrst;

// mic
static u32 *s_micBuf; static u32 s_micSize, s_micDataSize; static bool s_micOn;
static double s_lastLoud;

static const struct { const char *name; uint32_t mask; } BUTTONS[] = {
	{ "A", KEY_A }, { "B", KEY_B }, { "X", KEY_X }, { "Y", KEY_Y }, { "L", KEY_L }, { "R", KEY_R },
	{ "ZL", KEY_ZL }, { "ZR", KEY_ZR }, { "START", KEY_START }, { "SELECT", KEY_SELECT },
	{ "up", KEY_DUP | KEY_CPAD_UP }, { "down", KEY_DDOWN | KEY_CPAD_DOWN }, { "left", KEY_DLEFT | KEY_CPAD_LEFT }, { "right", KEY_DRIGHT | KEY_CPAD_RIGHT },
	{ "D-pad up", KEY_DUP }, { "D-pad down", KEY_DDOWN }, { "D-pad left", KEY_DLEFT }, { "D-pad right", KEY_DRIGHT },
	{ "circle pad up", KEY_CPAD_UP }, { "circle pad down", KEY_CPAD_DOWN }, { "circle pad left", KEY_CPAD_LEFT }, { "circle pad right", KEY_CPAD_RIGHT },
	{ "C-stick up", KEY_CSTICK_UP }, { "C-stick down", KEY_CSTICK_DOWN }, { "C-stick left", KEY_CSTICK_LEFT }, { "C-stick right", KEY_CSTICK_RIGHT },
	{ "any", 0xFFFFFFFF & ~KEY_TOUCH },
};

uint32_t input_button_mask(const char *name) {
	for (unsigned i = 0; i < sizeof BUTTONS / sizeof BUTTONS[0]; i++) if (!strcasecmp(BUTTONS[i].name, name)) return BUTTONS[i].mask;
	return 0;
}

void input_init(void) {
	HIDUSER_EnableAccelerometer();
	HIDUSER_EnableGyroscope();
	HIDUSER_GetGyroscopeRawToDpsCoefficient(&s_gyroCoef);
	if (s_gyroCoef <= 0) s_gyroCoef = 14.375f;
	// The Circle Pad Pro service (ir:rst) is left off: on an old 3DS, holding it is the prime suspect for the
	// game freezing when HOME is pressed, and almost nobody has the accessory.
}
void input_exit(void) {
	HIDUSER_DisableAccelerometer();
	HIDUSER_DisableGyroscope();
	if (s_micOn) { MICU_StopSampling(); micExit(); }
	if (s_irrst) irrstExit();
}

uint32_t input_key_mask(const char *k) {
	for (int i = 0; i < P.nkeys; i++) if (!strcmp(P.keynames[i]->s, k)) return P.keymap[i];
	return 0;
}
bool input_key_down(const char *k) {
	if (!strcmp(k, "any")) return (s_held & ~KEY_TOUCH) != 0;
	uint32_t m = input_key_mask(k);
	return m && (s_held & m);
}
uint32_t input_held(void) { return s_held; }
bool input_touching(void) { return s_touching; }
double input_mouse_x(void) { return s_mx; }
double input_mouse_y(void) { return s_my; }
int input_touch_px(void) { return s_touch.px; }
int input_touch_py(void) { return s_touch.py; }
int input_circle(int axis) { int v = axis ? s_cpad.dy : s_cpad.dx; v = v * 100 / 150; return v > 100 ? 100 : v < -100 ? -100 : v; }
int input_cstick(int axis) { int v = axis ? s_cstick.dy : s_cstick.dx; v = v * 100 / 150; return v > 100 ? 100 : v < -100 ? -100 : v; }
// libctru's angularRate is { x, z, y } in memory: slot 1 = pitch (about x), slot 2 (.z) = yaw (about the axis out
// of the touch screen), slot 3 (.y) = roll (about the axis towards you) - libctru's own comments and Azahar agree
// that slot 2 is yaw. axis: 0 pitch, 1 roll, 2 yaw.
float input_gyro(int axis) {
	float r = axis == 0 ? s_gyro.x : axis == 1 ? s_gyro.y : s_gyro.z;
	return r / s_gyroCoef;
}
float input_accel(int axis) { return (axis == 0 ? s_acc.x : axis == 1 ? s_acc.y : s_acc.z) / 512.0f; }
float input_tilt(int dir) {
	float x = s_acc.x, y = s_acc.y, z = s_acc.z;
	if (dir == 0) return atan2f(x, sqrtf(y * y + z * z)) * 180 / (float)M_PI;
	return atan2f(z, sqrtf(x * x + y * y)) * 180 / (float)M_PI;
}

static void touch_to_stage(int px, int py, double *x, double *y) {
	if (P.flags & PF_CLASSIC) { *x = (px - 160) * 1.5; *y = (120 - py) * 1.5; }
	else { *x = px - 160; *y = -py; }
}

static void pause_menu(void) {
	if (s_down & (KEY_DUP | KEY_CPAD_UP)) s_pauseSel = (s_pauseSel + 2) % 3;
	if (s_down & (KEY_DDOWN | KEY_CPAD_DOWN)) s_pauseSel = (s_pauseSel + 1) % 3;
	if (s_down & KEY_TOUCH) {
		int py = s_touch.py;
		if (py >= 80 && py < 110) s_pauseSel = 0; else if (py >= 115 && py < 145) s_pauseSel = 1; else if (py >= 150 && py < 180) s_pauseSel = 2; else return;
		s_down |= KEY_A;
	}
	if (s_down & KEY_B) { s_paused = false; return; }
	if (s_down & KEY_A) {
		if (s_pauseSel == 0) s_paused = false;
		else if (s_pauseSel == 1) { s_paused = false; vm_green_flag(); }
		else s_paused = 2;
	}
}

void text_draw(const char *s, int n, float x, float y, float scale, u32 color);
float text_width(const char *s, int n, float scale);

void input_draw_overlay(void) {
	if (!s_paused) return;
	C2D_DrawRectSolid(0, 0, 0.95f, 320, 240, C2D_Color32(0, 0, 0, 170));
	const char *items[3] = { "Resume", "Restart (green flag)", "Quit" };
	text_draw("Paused", 6, 160 - text_width("Paused", 6, 0.7f) / 2, 30, 0.7f, C2D_Color32(255, 255, 255, 255));
	for (int i = 0; i < 3; i++) {
		float y = 80 + i * 35;
		u32 bg = i == s_pauseSel ? C2D_Color32(0x4c, 0x97, 0xff, 255) : C2D_Color32(60, 60, 70, 255);
		C2D_DrawRectSolid(60, y, 0.96f, 200, 30, bg);
		int n = (int)strlen(items[i]);
		text_draw(items[i], n, 160 - text_width(items[i], n, 0.5f) / 2, y + 6, 0.5f, C2D_Color32(255, 255, 255, 255));
	}
}

bool input_update(void) {
	hidScanInput();
	s_held = hidKeysHeld(); s_down = hidKeysDown(); s_up = hidKeysUp();
	hidTouchRead(&s_touch);
	hidCircleRead(&s_cpad);
	if (s_irrst) { irrstScanInput(); irrstCstickRead(&s_cstick); uint32_t ih = irrstKeysHeld(); s_down |= ih & ~s_held; s_held |= ih; }
	else hidCstickRead(&s_cstick);
	hidAccelRead(&s_acc);
	hidGyroRead(&s_gyro);
	s_wasTouching = s_touching;
	s_touching = (s_held & KEY_TOUCH) != 0;

	// SELECT + START opens the pause menu
	if ((s_held & KEY_SELECT) && (s_down & KEY_START)) { s_paused = !s_paused; s_pauseSel = 0; return true; }
	if (s_paused) { pause_menu(); return s_paused != 2; }

	double now = vm_now();
	if (s_touching) touch_to_stage(s_touch.px, s_touch.py, &s_mx, &s_my);

	// touch = mouse: clicks and dragging
	if (s_touching && !s_wasTouching) {
		s_downX = s_mx; s_downY = s_my; s_dragMoved = false;
		Target *t = pick_target(s_mx, s_my);
		s_clickTarget = t;
		if (t && t->draggable) {
			s_drag = t; s_dragDX = t->x - s_mx; s_dragDY = t->y - s_my;
		} else if (t) vm_start_hats(HAT_CLICKED, 0, t, 0);
		else vm_start_hats(HAT_CLICKED, 0, g_stage, 0);
	}
	if (s_drag) {
		if (!s_drag->alive) s_drag = NULL;
		else if (s_touching) {
			if (fabs(s_mx - s_downX) + fabs(s_my - s_downY) > 3 && !s_dragMoved) { s_dragMoved = true; vm_target_front(s_drag); }
			if (s_dragMoved) target_set_xy(s_drag, s_mx + s_dragDX, s_my + s_dragDY, true);
		} else {
			if (!s_dragMoved) vm_start_hats(HAT_CLICKED, 0, s_drag, 0);
			s_drag = NULL;
		}
	}

	// key hats (with keyboard-like repeat)
	for (int i = 0; i < P.nkeys; i++) {
		uint32_t m = P.keymap[i];
		if (!m) continue;
		bool held = (s_held & m) != 0, pressed = (s_down & m) && !(((s_held & ~s_down) & m));
		uint32_t si = 0;
		for (int k = 0; k < P.nstrs; k++) if (P.strs[k] == P.keynames[i]) { si = k; break; }
		if (pressed) { vm_start_hats(HAT_KEY, si, NULL, 0); s_keyHoldT[i] = now; s_keyRepeatT[i] = now + 0.5; }
		else if (held && now >= s_keyRepeatT[i] && s_keyHoldT[i] > 0) { vm_start_hats(HAT_KEY, si, NULL, 0); s_keyRepeatT[i] = now + 1.0 / 30; }
		if (!held) s_keyHoldT[i] = 0;
	}
	// "when any key pressed": any button press
	if (s_down & ~KEY_TOUCH) {
		for (int k = 0; k < P.nstrs; k++) if (!strcmp(P.strs[k]->s, "any")) { vm_start_hats(HAT_KEY, k, NULL, 0); break; }
	}
	// 3DS button hats: param is the button mask
	if (s_down & ~KEY_TOUCH) {
		for (unsigned b = 0; b < sizeof BUTTONS / sizeof BUTTONS[0]; b++)
			if (s_down & BUTTONS[b].mask) vm_start_hats(HAT_BUTTON, BUTTONS[b].mask, NULL, 0);
	}
	// shake
	float ax = input_accel(0), ay = input_accel(1), az = input_accel(2);
	float mag = sqrtf(ax * ax + ay * ay + az * az);
	if (fabsf(mag - 1) > 0.9f && now - s_lastShake > 0.6) { s_lastShake = now; vm_start_hats(HAT_SHAKEN, 0, NULL, 0); }
	return true;
}

// ---------------------------------------------------------------- microphone
// going HOME: the microphone is handed back (it starts again by itself the next time a block uses it)
void input_mic_release(void) {
	if (!s_micOn) return;
	MICU_StopSampling(); micExit();
	free(s_micBuf); s_micBuf = NULL;
	s_micOn = false;
}
bool input_mic_start(void) {
	if (s_micOn) return true;
	s_micSize = 0x30000;
	s_micBuf = memalign(0x1000, s_micSize);
	if (!s_micBuf) return false;
	if (R_FAILED(micInit((u8 *)s_micBuf, s_micSize))) { free(s_micBuf); s_micBuf = NULL; return false; }
	s_micDataSize = micGetSampleDataSize();
	MICU_SetAllowShellClosed(true);
	if (R_FAILED(MICU_StartSampling(MICU_ENCODING_PCM16_SIGNED, MICU_SAMPLE_RATE_16360, 0, s_micDataSize, true))) { micExit(); free(s_micBuf); s_micBuf = NULL; return false; }
	s_micOn = true;
	return true;
}

double input_loudness(void) {
	if (!input_mic_start()) return -1;
	u32 off = micGetLastSampleOffset();
	int16_t *pcm = (int16_t *)s_micBuf;
	int total = s_micDataSize / 2, n = 1024;
	double sum = 0;
	int pos = (int)(off / 2);
	for (int i = 0; i < n; i++) {
		int idx = pos - 1 - i;
		while (idx < 0) idx += total;
		double s = pcm[idx] / 32768.0;
		sum += s * s;
	}
	double rms = sqrt(sum / n);
	if (s_lastLoud > 0) rms = fmax(rms, s_lastLoud * 0.6);
	s_lastLoud = rms;
	rms *= 1.63; rms = sqrt(rms); rms = round(rms * 100);
	return fmin(rms, 100);
}

bool input_mic_record(double secs, int16_t **out, int *samples, int *rate, bool *started) {
	static u32 startOff; static int need; static int16_t *buf; static int got;
	if (!input_mic_start()) { *out = NULL; *samples = 0; return true; }
	int total = s_micDataSize / 2;
	if (!*started) {
		*started = true;
		startOff = micGetLastSampleOffset() / 2;
		need = (int)(fmin(secs, 10) * 16360);
		buf = linearAlloc(need * 2 + 2);
		got = 0;
		return false;
	}
	u32 off = micGetLastSampleOffset() / 2;
	int16_t *pcm = (int16_t *)s_micBuf;
	while (startOff != off && got < need) { buf[got++] = pcm[startOff]; startOff = (startOff + 1) % total; }
	if (got < need) return false;
	DSP_FlushDataCache(buf, need * 2);
	*out = buf; *samples = need; *rate = 16360;
	return true;
}

// ---------------------------------------------------------------- ask
Str *input_ask(const char *question) {
	SwkbdState kb;
	char out[512] = { 0 };
	swkbdInit(&kb, SWKBD_TYPE_NORMAL, 2, 500);
	swkbdSetHintText(&kb, question && *question ? question : "");
	if (question && *question) {
		swkbdSetFeatures(&kb, SWKBD_PREDICTIVE_INPUT);
	}
	SwkbdButton b = swkbdInputText(&kb, out, sizeof out);
	if (b == SWKBD_BUTTON_NONE || b == SWKBD_BUTTON_LEFT) out[0] = 0;
	return str_cstr(out);
}
