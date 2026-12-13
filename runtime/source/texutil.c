#include "texutil.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <zlib.h>

bool tex_read_file(const char *path, uint8_t **data, uint32_t *size) {
	FILE *f = fopen(path, "rb");
	if (!f) return false;
	fseek(f, 0, SEEK_END); long n = ftell(f); fseek(f, 0, SEEK_SET);
	if (n < 4) { fclose(f); return false; }
	uint8_t *raw = malloc(n);
	if (!raw) { fclose(f); return false; }
	fread(raw, 1, n, f); fclose(f);
	uint32_t full; memcpy(&full, raw, 4);
	uint8_t *out = malloc(full ? full : 1);
	if (!out) { free(raw); return false; }
	uLongf dl = full;
	int r = uncompress(out, &dl, raw + 4, n - 4);
	free(raw);
	if (r != Z_OK) { free(out); return false; }
	*data = out; *size = (uint32_t)dl;
	return true;
}

static int pow2(int v) { int p = 8; while (p < v) p <<= 1; return p; }

bool tex_from_rgba(C3D_Tex *tex, Tex3DS_SubTexture *sub, const uint32_t *rgba, int w, int h) {
	if (w > 1024) w = 1024;
	if (h > 1024) h = 1024;
	int tw = pow2(w), th = pow2(h);
	if (!C3D_TexInit(tex, tw, th, GPU_RGBA8)) return false;
	uint32_t *dst = (uint32_t *)tex->data;
	memset(dst, 0, (size_t)tw * th * 4);
	for (int y = 0; y < h; y++) {
		for (int x = 0; x < w; x++) {
			uint32_t p = rgba[y * w + x];   // bytes r g b a
			uint8_t r = p, g = p >> 8, b = p >> 16, a = p >> 24;
			uint32_t o = ((y >> 3) * (tw >> 3) + (x >> 3)) * 64 + morton8(x, y);
			dst[o] = ((uint32_t)r << 24) | ((uint32_t)g << 16) | ((uint32_t)b << 8) | a;
		}
	}
	C3D_TexFlush(tex);
	C3D_TexSetFilter(tex, GPU_LINEAR, GPU_LINEAR);
	C3D_TexSetWrap(tex, GPU_CLAMP_TO_EDGE, GPU_CLAMP_TO_EDGE);
	sub->width = w; sub->height = h;
	sub->left = 0; sub->top = 1; sub->right = (float)w / tw; sub->bottom = 1 - (float)h / th;
	return true;
}

void tex_swizzle_565(C3D_Tex *tex, const uint16_t *rgb, int w, int h) {
	uint16_t *dst = (uint16_t *)tex->data;
	int tw = tex->width;
	for (int y = 0; y < h && y < tex->height; y++)
		for (int x = 0; x < w && x < tw; x++)
			dst[((y >> 3) * (tw >> 3) + (x >> 3)) * 64 + morton8(x, y)] = rgb[y * w + x];
	C3D_TexFlush(tex);
}

uint32_t tex_get_pixel(C3D_Tex *tex, int x, int y) {
	if (x < 0 || y < 0 || x >= tex->width || y >= tex->height) return 0;
	uint32_t *d = (uint32_t *)tex->data;
	uint32_t o = ((y >> 3) * (tex->width >> 3) + (x >> 3)) * 64 + morton8(x, y);
	GSPGPU_InvalidateDataCache(&d[o], 4);
	uint32_t v = d[o];   // 0xRRGGBBAA
	uint8_t r = v >> 24, g = v >> 16, b = v >> 8, a = v;
	return r | (g << 8) | (b << 16) | ((uint32_t)a << 24);
}
