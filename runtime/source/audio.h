#pragma once
#include "vm.h"

void audio_init(void);
void audio_exit(void);
void audio_update(void);                       // once per frame: finished sounds, effects
int audio_play(Target *t, int soundIndex);     // returns a handle (> 0) or 0
bool audio_playing(int handle);
void audio_stop_target(Target *t);
void audio_stop_all(void);
void audio_target_changed(Target *t);          // volume / pitch / pan changed
void audio_note(Target *t, double note, double secs, int instrument);
void audio_drum(Target *t, int drum);
bool audio_load_sound(Sound *s);
// a sound made at run time (microphone recording): adds it to the sprite
int audio_add_sound(Sprite *s, const char *name, int16_t *pcm, int samples, int rate);
