// Pocket Blocks player: runs a compiled Scratch-style project from romfs:/project.bin
#include <3ds.h>
#include <citro2d.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include "vm.h"
#include "render.h"
#include "audio.h"
#include "input.h"
#include "net.h"
#include "n3ds.h"

// HOME / sleep / close events go to sdmc:/3ds/PocketBlocks/home_events.log, so a freeze can be traced
// (the last line written is where it stopped). Kept small: started afresh past 16 KB.
static aptHookCookie s_aptCookie;
static void event_log(const char *what) {
	static const char *path = "sdmc:/3ds/PocketBlocks/home_events.log";
	FILE *f = fopen(path, "rb");
	long size = 0;
	if (f) { fseek(f, 0, SEEK_END); size = ftell(f); fclose(f); }
	f = fopen(path, size > 16384 ? "wb" : "ab");
	if (!f) return;
	fprintf(f, "%llu %s %s\n", (unsigned long long)osGetTime(), P.title ? P.title->s : "?", what);
	fclose(f);
}
static volatile bool s_logNextFrame;
static void on_apt(APT_HookType t, void *arg) {
	(void)arg;
	static const char *names[] = { "suspend (HOME pressed)", "restore (back in the game)", "sleep", "wake up", "exit" };
	event_log(t <= APTHOOK_ONEXIT ? names[t] : "other");
	// hand back everything the HOME Menu may need: screen backlights, camera, microphone
	if (t == APTHOOK_ONSUSPEND || t == APTHOOK_ONEXIT) { render_backlights_for_home(true); cam_home(true); input_mic_release(); }
	if (t == APTHOOK_ONRESTORE) { render_backlights_for_home(false); cam_home(false); }
	if (t == APTHOOK_ONRESTORE || t == APTHOOK_ONWAKEUP) s_logNextFrame = true;
}
// Hooks run newest first, so this one (added before the graphics library's) runs after it: its line means
// the graphics finished and paused. The sound hook likewise runs after the sound library put the sound chip
// to sleep. A freeze between two lines shows which step of the hand-off to HOME never finished.
static aptHookCookie s_aptLateCookie;
static void on_apt_late(APT_HookType t, void *arg) {
	(void)arg;
	if (t == APTHOOK_ONSUSPEND) event_log("  graphics paused");
	else if (t == APTHOOK_ONSLEEP) event_log("  graphics ready for sleep");
}
static dspHookCookie s_dspCookie;
static void on_dsp(DSP_HookType t) {
	event_log(t == DSPHOOK_ONSLEEP ? "  sound chip asleep" : t == DSPHOOK_ONWAKEUP ? "  sound chip awake" : "  sound chip cancelled");
}

static void fatal_screen(const char *msg) {
	gfxInitDefault();
	consoleInit(GFX_TOP, NULL);
	printf("\x1b[2;2HPocket Blocks\n\n  %s\n\n  Press START to quit.", msg);
	while (aptMainLoop()) {
		hidScanInput();
		if (hidKeysDown() & KEY_START) break;
		gspWaitForVBlank();
	}
	gfxExit();
}

int main(int argc, char **argv) {
	(void)argc; (void)argv;
	osSetSpeedupEnable(true);
	romfsInit();
	srand((unsigned)osGetTime());
	if (!vm_load("romfs:/project.bin")) {
		fatal_screen("This game's project file is missing or damaged.");
		romfsExit();
		return 0;
	}
	aptHook(&s_aptLateCookie, on_apt_late, NULL);
	dspHook(&s_dspCookie, on_dsp);
	render_init();
	audio_init();
	input_init();
	n3ds_init();
	net_init();
	mkdir("sdmc:/3ds", 0777); mkdir("sdmc:/3ds/PocketBlocks", 0777);
	event_log("start");
	aptHook(&s_aptCookie, on_apt, NULL);
	vm_green_flag();

	bool fps60 = (P.flags & PF_FPS60) != 0;
	int tick = 0;
	for (;;) {
		// going HOME: silence every sound first, so the sound chip has nothing playing when it is put to sleep
		if (aptShouldJumpToHome()) { audio_stop_all(); event_log("  sounds stopped, handing over to HOME"); }
		if (!aptMainLoop()) break;
		if (!input_update()) break;
		bool step = fps60 || (tick++ & 1) == 0;
		if (!step) { gspWaitForVBlank(); continue; }
		net_update();
		cam_update();
		audio_update();
		vm_frame();
		render_frame();
		if (s_logNextFrame) { s_logNextFrame = false; event_log("  drawing again"); }
	}

	event_log("closing");
	render_backlights_for_home(true);   // never leave a screen dark after the game
	aptUnhook(&s_aptCookie);
	aptUnhook(&s_aptLateCookie);
	net_exit();
	n3ds_exit();
	input_exit();
	audio_exit();
	dspUnhook(&s_dspCookie);
	render_exit();
	romfsExit();
	return 0;
}
