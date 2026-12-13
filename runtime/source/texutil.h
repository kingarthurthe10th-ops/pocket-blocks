#pragma once
#include <3ds.h>
#include <citro2d.h>

// Reads a romfs asset: u32 raw size + zlib stream. *data is malloc'd.
bool tex_read_file(const char *path, uint8_t **data, uint32_t *size);
// Makes a power-of-two RGBA8 texture from RGBA rows (bytes r,g,b,a; top row first).
bool tex_from_rgba(C3D_Tex *tex, Tex3DS_SubTexture *sub, const uint32_t *rgba, int w, int h);
// Updates an existing RGB565 texture from rows (top row first).
void tex_swizzle_565(C3D_Tex *tex, const uint16_t *rgb, int w, int h);
// Reads a texel of an RGBA8 texture as RGBA bytes packed little-endian (r | g<<8 | b<<16 | a<<24).
uint32_t tex_get_pixel(C3D_Tex *tex, int x, int y);
static inline uint32_t morton8(int x, int y) {
	return (x & 1) | ((y & 1) << 1) | ((x & 2) << 1) | ((y & 2) << 2) | ((x & 4) << 2) | ((y & 4) << 3);
}
