#pragma once
#include "vm.h"

void input_init(void);
void input_exit(void);
bool input_update(void);           // reads buttons/touch/motion, starts hats; false = quit
void input_draw_overlay(void);
uint32_t input_key_mask(const char *scratchKey);
bool input_key_down(const char *scratchKey);
uint32_t input_held(void);
bool input_touching(void);
double input_mouse_x(void), input_mouse_y(void);
int input_touch_px(void), input_touch_py(void);
double input_loudness(void);
bool input_mic_start(void);
void input_mic_release(void);
// records `secs` of microphone audio (blocking is avoided: call repeatedly until it returns true)
bool input_mic_record(double secs, int16_t **pcm, int *samples, int *rate, bool *started);
float input_gyro(int axis);        // degrees per second: 0 pitch, 1 roll, 2 yaw
float input_accel(int axis);       // g
float input_tilt(int dir);         // 0 left-right, 1 forward-back (degrees)
int input_circle(int axis);        // -100..100
int input_cstick(int axis);
uint32_t input_button_mask(const char *name);
Str *input_ask(const char *question);   // software keyboard
