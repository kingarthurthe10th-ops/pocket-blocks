#pragma once
#include "vm.h"

void render_init(void);
void render_exit(void);
void render_frame(void);
void render_monitor_dirty(void);
void render_monitor_show(Thr *th, uint16_t ref, bool isList, bool show);
void render_free_fx(Target *t);
bool render_screen_on(int screen);
void render_backlights_for_home(bool leaving);
void render_set_backlight(int screen, bool on);
void render_camera_frame(int screen, const uint16_t *rgb565, int w, int h);   // NULL turns it off

// pen (queued, drawn into the pen layers at the next frame)
void pen_line(Target *t, double x0, double y0, double x1, double y1);
void pen_stamp(Target *t);
void pen_clear(void);                     // erase all (both layers)
void pen_clear_layers(int mask);          // 1 normal layer, 2 top layer
uint32_t pen_pixel(int layer, double x, double y);   // RGBA of a pen layer (0 normal, 1 top) at a stage point (last frame)

// collide.c
typedef struct { float l, r, b, t; } Rect;   // stage units, y up
bool target_bounds(Target *t, Rect *out);
bool target_hit(Target *t, double x, double y);
uint32_t target_color_at(Target *t, double x, double y);   // RGBA (0 alpha if outside)
bool touching_target(Target *a, Target *b);
bool touching_edge(Target *t);
bool touching_color(Target *t, uint32_t rgb, bool useMask, uint32_t maskRgb);
Target *pick_target(double x, double y);
void stage_bounds_at(double y, float *l, float *r, float *b, float *t);
void fence_target(Target *t);
