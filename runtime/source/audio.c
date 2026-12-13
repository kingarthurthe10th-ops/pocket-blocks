// Sounds through the DSP: one voice per (sprite, sound) like Scratch, plus a small synth for the Music blocks.
#include "audio.h"
#include "texutil.h"
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <math.h>

#define NCH 24
typedef struct {
	bool used;
	Target *t; int sound;       // sound index, or -1 for a synth note
	int handle;
	ndspWaveBuf wb;
	int16_t *own;               // synth buffer to free
	uint64_t started;
	int rate;
} Chan;

static Chan s_ch[NCH];
static bool s_ok;
static int s_nextHandle = 1;

void audio_init(void) {
	s_ok = R_SUCCEEDED(ndspInit());
	if (!s_ok) return;
	ndspSetOutputMode(NDSP_OUTPUT_STEREO);
	for (int i = 0; i < NCH; i++) {
		ndspChnReset(i);
		ndspChnSetInterp(i, NDSP_INTERP_LINEAR);
		ndspChnSetFormat(i, NDSP_FORMAT_MONO_PCM16);
	}
}
void audio_exit(void) {
	if (!s_ok) return;
	for (int i = 0; i < NCH; i++) ndspChnReset(i);
	for (int i = 0; i < NCH; i++) if (s_ch[i].own) linearFree(s_ch[i].own);
	ndspExit();
}

bool audio_load_sound(Sound *s) {
	if (s->pcm) return true;
	if (s->file < 0) return false;
	char path[64];
	snprintf(path, sizeof path, "romfs:/s/%d.bin", s->file);
	uint8_t *d; uint32_t n;
	if (!tex_read_file(path, &d, &n)) { s->file = -1; return false; }
	s->pcm = linearAlloc(n ? n : 2);
	if (!s->pcm) { free(d); return false; }
	memcpy(s->pcm, d, n);
	free(d);
	s->samples = n / 2;
	DSP_FlushDataCache(s->pcm, n);
	return true;
}

static void chan_free(int i) {
	ndspChnWaveBufClear(i);
	if (s_ch[i].own) { linearFree(s_ch[i].own); s_ch[i].own = NULL; }
	s_ch[i].used = false; s_ch[i].t = NULL;
}

static void chan_mix(int i) {
	Chan *c = &s_ch[i];
	Target *t = c->t;
	float vol = t ? (float)fmax(0, fmin(100, t->volume)) / 100 : 1;
	float pan = t ? (float)fmax(-100, fmin(100, t->sPan)) / 100 : 0;
	float mix[12] = { 0 };
	mix[0] = vol * fminf(1, 1 - pan);
	mix[1] = vol * fminf(1, 1 + pan);
	ndspChnSetMix(i, mix);
	if (c->sound >= 0) {
		double pitch = t ? t->sPitch : 0;
		ndspChnSetRate(i, (float)(c->rate * pow(2, pitch / 120)));
	} else ndspChnSetRate(i, (float)c->rate);
}

static int chan_get(Target *t, int sound) {
	if (sound >= 0)
		for (int i = 0; i < NCH; i++) if (s_ch[i].used && s_ch[i].t == t && s_ch[i].sound == sound) { chan_free(i); return i; }
	for (int i = 0; i < NCH; i++) if (!s_ch[i].used) return i;
	int oldest = 0;
	for (int i = 1; i < NCH; i++) if (s_ch[i].started < s_ch[oldest].started) oldest = i;
	chan_free(oldest);
	return oldest;
}

static int start(int i, Target *t, int sound, int16_t *pcm, int samples, int rate, int16_t *own) {
	Chan *c = &s_ch[i];
	c->used = true; c->t = t; c->sound = sound; c->own = own; c->rate = rate;
	c->handle = s_nextHandle++; c->started = svcGetSystemTick();
	memset(&c->wb, 0, sizeof c->wb);
	c->wb.data_vaddr = pcm; c->wb.nsamples = samples; c->wb.looping = false;
	ndspChnReset(i);
	ndspChnSetInterp(i, NDSP_INTERP_LINEAR);
	ndspChnSetFormat(i, NDSP_FORMAT_MONO_PCM16);
	chan_mix(i);
	ndspChnWaveBufAdd(i, &c->wb);
	return c->handle;
}

int audio_play(Target *t, int si) {
	if (!s_ok || si < 0 || si >= t->spr->nsounds) return 0;
	Sound *s = &t->spr->sounds[si];
	if (!audio_load_sound(s) || s->samples <= 0) return 0;
	int i = chan_get(t, si);
	return start(i, t, si, s->pcm, s->samples, s->rate, NULL);
}

bool audio_playing(int handle) {
	if (!s_ok) return false;
	for (int i = 0; i < NCH; i++) {
		Chan *c = &s_ch[i];
		if (c->used && c->handle == handle) return c->wb.status != NDSP_WBUF_DONE;
	}
	return false;
}

void audio_update(void) {
	if (!s_ok) return;
	for (int i = 0; i < NCH; i++) if (s_ch[i].used && s_ch[i].wb.status == NDSP_WBUF_DONE) chan_free(i);
}
void audio_stop_target(Target *t) { for (int i = 0; i < NCH; i++) if (s_ch[i].used && s_ch[i].t == t) chan_free(i); }
void audio_stop_all(void) { for (int i = 0; i < NCH; i++) if (s_ch[i].used) chan_free(i); }
void audio_target_changed(Target *t) { for (int i = 0; i < NCH; i++) if (s_ch[i].used && s_ch[i].t == t) chan_mix(i); }

int audio_add_sound(Sprite *s, const char *name, int16_t *pcm, int samples, int rate) {
	for (int i = 0; i < s->nsounds; i++) if (!strcmp(s->sounds[i].name->s, name)) {
		// replace in place (stop voices using the old buffer first)
		for (int c = 0; c < NCH; c++) if (s_ch[c].used && s_ch[c].sound == i && s_ch[c].t && s_ch[c].t->spr == s) chan_free(c);
		if (s->sounds[i].pcm) linearFree(s->sounds[i].pcm);
		s->sounds[i].pcm = pcm; s->sounds[i].samples = samples; s->sounds[i].rate = rate; s->sounds[i].file = -1;
		return i;
	}
	s->sounds = realloc(s->sounds, sizeof(Sound) * (s->nsounds + 1));
	Sound *so = &s->sounds[s->nsounds];
	memset(so, 0, sizeof *so);
	so->name = str_perm(name, (int)strlen(name));
	so->pcm = pcm; so->samples = samples; so->rate = rate; so->file = -1;
	return s->nsounds++;
}

// ---------------------------------------------------------------- music synth
#define SR 22050
static uint32_t s_rng = 22222;
static float frand(void) { s_rng ^= s_rng << 13; s_rng ^= s_rng >> 17; s_rng ^= s_rng << 5; return (s_rng & 0xFFFF) / 32768.0f - 1; }

// instrument families: 0 plucked/struck, 1 sustained (organ/winds), 2 bright synth, 3 pad, 4 mallets/bells
static const uint8_t INSTR_FAMILY[22] = { 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 3, 4, 4, 4, 4, 2, 3 };

// Notes are built with a sine table and step-by-step envelopes: the old 3DS is too slow for
// sin()/exp() on every sample (a 1 s note used to stall a frame or more).
#define SINE_N 1024
static float s_sine[SINE_N];
static inline float sine_at(float p) { return s_sine[(int)(p * SINE_N) & (SINE_N - 1)]; }
static void sine_init(void) {
	static bool done;
	if (done) return;
	for (int i = 0; i < SINE_N; i++) s_sine[i] = (float)sin(2 * M_PI * i / SINE_N);
	done = true;
}

void audio_note(Target *t, double note, double secs, int instrument) {
	if (!s_ok) return;
	sine_init();
	if (secs > 4) secs = 4;
	if (secs < 0.02) secs = 0.02;
	int fam = instrument >= 1 && instrument <= 21 ? INSTR_FAMILY[instrument] : 0;
	bool struck = fam == 0 || fam == 4;
	float tail = struck ? 0.6f : 0.08f;
	int n = (int)((secs + tail) * SR), held = (int)(secs * SR);
	int16_t *buf = linearAlloc(n * 2);
	if (!buf) return;
	float dph = (float)(440 * pow(2, (note - 69) / 12) / SR);
	float ph = 0, ph2 = 0;
	// per-sample multipliers for the decays
	float env = 1, envK = expf(-(fam == 0 ? 3.0f : 5.0f) / SR);
	float env2 = 1, env2K = expf(-20.0f / SR);
	float rel = 1, relK = expf(-30.0f / SR);
	float atk = fam == 1 ? 30.0f : fam == 2 ? 60.0f : 4.0f, atkStep = atk / SR, ramp = 0;
	for (int i = 0; i < n; i++) {
		float v, e;
		switch (fam) {
		case 0: e = env; v = sine_at(ph) * 0.6f + sine_at(ph * 2) * 0.25f + sine_at(ph * 3) * 0.1f; break;
		case 1: e = ramp; v = sine_at(ph) * 0.6f + sine_at(ph * 2) * 0.2f + sine_at(ph * 4) * 0.1f; break;
		case 2: e = ramp; v = (ph < 0.5f ? 0.5f : -0.5f) + (ph * 2 - 1) * 0.2f; break;
		case 3: e = ramp; v = sine_at(ph) * 0.4f + sine_at(ph2) * 0.4f; break;
		default: e = env; v = sine_at(ph) * 0.7f + sine_at(ph * 4) * 0.15f * env2; break;
		}
		if (i >= held && !struck) { e *= rel; rel *= relK; }   // held notes fade fast after their length; struck notes ring out
		buf[i] = (int16_t)(v * e * 22000);
		ph += dph; if (ph >= 1) ph -= 1;
		ph2 += dph * 1.005f; if (ph2 >= 1) ph2 -= 1;
		env *= envK; env2 *= env2K;
		if (ramp < 1) { ramp += atkStep; if (ramp > 1) ramp = 1; }
	}
	DSP_FlushDataCache(buf, n * 2);
	int c = chan_get(t, -1);
	start(c, t, -1, buf, n, SR, buf);
}

// Drums never change (the noise is fixed too), so each one is made once and kept.
static int16_t *s_drum[19];
static int s_drumLen[19];

void audio_drum(Target *t, int drum) {
	if (!s_ok) return;
	if (drum < 1 || drum > 18) drum = 1;
	if (s_drum[drum]) {
		int c = chan_get(t, -1);
		start(c, t, -1, s_drum[drum], s_drumLen[drum], SR, NULL);
		return;
	}
	double len = 0.35;
	if (drum == 4 || drum == 5 || drum == 12) len = 1.0;
	int n = (int)(len * SR);
	int16_t *buf = linearAlloc(n * 2);
	if (!buf) return;
	double ph = 0;
	for (int i = 0; i < n; i++) {
		double tt = (double)i / SR, v = 0;
		switch (drum) {
		case 2: { double f = 150 * exp(-tt * 12) + 45; ph += f / SR; v = sin(2 * M_PI * ph) * exp(-tt * 9); break; }   // bass drum
		case 1: v = (frand() * 0.7 + sin(2 * M_PI * 190 * tt) * 0.3) * exp(-tt * 18); break;                       // snare
		case 3: case 9: case 10: v = sin(2 * M_PI * (drum == 9 ? 2400 : 1600) * tt) * exp(-tt * 45); break;      // stick, claves, block
		case 4: case 5: v = frand() * exp(-tt * (drum == 4 ? 3 : 6)) * 0.6; break;                                // cymbal, open hat
		case 6: case 7: case 15: case 16: v = frand() * exp(-tt * 40) * 0.6; break;                               // closed hat, tambourine...
		case 8: v = frand() * (exp(-tt * 30) + 0.5 * exp(-fabs(tt - 0.012) * 300)) * 0.7; break;                // clap
		case 11: v = (sin(2 * M_PI * 560 * tt) + sin(2 * M_PI * 845 * tt)) * 0.4 * exp(-tt * 12); break;        // cowbell
		case 12: v = sin(2 * M_PI * 4200 * tt) * exp(-tt * 3) * 0.5; break;                                       // triangle
		case 13: case 14: { double f = (drum == 13 ? 400 : 260) * (1 + exp(-tt * 30)); ph += f / SR; v = sin(2 * M_PI * ph) * exp(-tt * 14); break; }
		default: { double f = 300 + 200 * sin(tt * 40); ph += f / SR; v = sin(2 * M_PI * ph) * exp(-tt * 8) * 0.6; break; }
		}
		buf[i] = (int16_t)(fmax(-1, fmin(1, v)) * 24000);
	}
	DSP_FlushDataCache(buf, n * 2);
	s_drum[drum] = buf; s_drumLen[drum] = n;
	int c = chan_get(t, -1);
	start(c, t, -1, buf, n, SR, NULL);
}
