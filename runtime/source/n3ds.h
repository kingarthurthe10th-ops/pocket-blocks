#pragma once
#include "vm.h"

void n3ds_init(void);
void n3ds_exit(void);
const char *n3ds_username(void);
int n3ds_battery(void);
bool n3ds_charging(void);
int n3ds_steps(void);
bool n3ds_headphones(void);
bool n3ds_is_new(void);
void n3ds_save(const char *key, const char *val);
const char *n3ds_load(const char *key);
void n3ds_camera_show(const char *which, int screen);
bool n3ds_take_photo(Target *t, const char *which, BlockState *bs);
void cam_update(void);
void cam_stop(void);
void cam_home(bool leaving);
