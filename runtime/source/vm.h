// The block interpreter: project data, targets (sprites, clones, stage) and threads.
#pragma once
#include <3ds.h>
#include <citro2d.h>
#include "value.h"
#include "ops_gen.h"

#define MAX_CLONES 300

typedef struct List { Value *items; int len, cap; bool visible; } List;

typedef struct Costume {
	Str *name;
	int file;                 // romfs:/t/<file>.bin (texture) and /m/<file>.bin (CPU pixels)
	float w, h, cx, cy;       // logical size and rotation centre (stage units, from the top-left)
	bool loaded;
	C3D_Tex tex;
	Tex3DS_SubTexture sub;
	C2D_Image img;
	uint32_t *pix;            // CPU copy (RGBA, row-major, top row first), pw x ph for w x h
	int pw, ph;
} Costume;

typedef struct Sound {
	Str *name;
	int file, rate, samples;
	int16_t *pcm;             // linear memory (for the DSP)
} Sound;

typedef struct Script {
	uint8_t hat, restart;
	uint32_t param;           // string index or number, depending on the hat
	uint32_t code, cond;      // cond: code for predicate hats (0xFFFFFFFF if none)
} Script;

typedef struct Sprite {       // shared by a sprite and all its clones
	Str *name;
	bool isStage;
	Costume *costumes; int ncostumes;
	Sound *sounds; int nsounds;
	Script *scripts; int nscripts;
	int nvars, nlists;
	Str **varNames, **listNames;
	int clones;
} Sprite;

enum { FX_COLOR, FX_FISHEYE, FX_WHIRL, FX_PIXELATE, FX_MOSAIC, FX_BRIGHTNESS, FX_GHOST, FX_COUNT };
enum { ROT_ALL, ROT_LR, ROT_NONE };

typedef struct Target {
	Sprite *spr;
	struct Target *original;
	bool isClone, alive;
	int id;
	double x, y, dir, size, volume, depth;
	bool visible, draggable;
	int rotStyle, costume;
	double fx[FX_COUNT];
	double sPitch, sPan;
	Value *vars;
	List *lists;
	uint8_t *edge;            // per script: last predicate state
	// pen
	bool penDown;
	bool penTop;                 // draws and stamps on the top pen layer
	double penH, penS, penV, penT, penSize, penShade;   // Scratch colour params 0..100, transparency, size
	// speech bubble
	Str *bubble; int bubbleKind;  // 0 none, 1 say, 2 think
	int bubbleThread;
	// music
	int instrument;
	// effects cache (CPU-made texture for colour/fisheye/whirl/pixelate/mosaic)
	void *fxCache;
	uint32_t *netSeq;          // per script: last network event handled
} Target;

typedef struct BlockState {   // per-thread state of the block that is waiting (wait, glide, ...)
	int active;
	double t0, dur, a, b, c, d;
	int i, j;
	void *p;
} BlockState;

typedef struct Frame {
	uint32_t ret;
	int argBase, nargs;
	uint16_t proc;
	uint8_t warp;
} Frame;

enum { TH_RUNNING, TH_YIELD, TH_DONE };

typedef struct Thr {
	int id;
	Target *t;
	int script;               // index into t->spr->scripts, -1 if none
	uint32_t pc, startPc;
	Value *stack; int sp, cap;
	Frame *frames; int fp, fcap;
	uint8_t status;
	BlockState bs;
	int tag;                  // broadcast-and-wait tag of the broadcast that started it
	uint64_t warpStart;
	Value netMsg; int netSender;   // the network message this thread handles
	Value retval;                  // value of the last custom reporter that returned
	int hatPlayer;
} Thr;

typedef struct Proc { uint32_t code; uint16_t nargs; uint8_t warp; } Proc;

typedef struct Monitor {
	uint8_t kind, mode, visible;   // kind 0 variable, 1 list; mode 0 normal, 1 large, 2 slider, 3 list
	int target;                    // index of the sprite's original target, -1 for stage/global
	int index;
	float x, y, w, h;
	Str *label;
	float scroll;
} Monitor;

typedef struct Project {
	uint32_t flags;
	Str **strs; int nstrs;
	uint8_t *code; uint32_t ncode;
	Proc *procs; int nprocs;
	Str **broadcasts; int nbroadcasts;
	Sprite *sprites; int nsprites;
	Monitor *monitors; int nmonitors;
	Str *title, *server;
	uint32_t keymap[64]; Str *keynames[64]; int nkeys;
} Project;

enum { PF_CLASSIC = 1, PF_FPS60 = 2, PF_TURBO = 4, PF_CLASSIC_MIRROR = 8, PF_INTERP = 16, PF_NO_P2P = 32 };

extern Project P;
extern Target *g_stage;
extern Target **g_targets; extern int g_ntargets;   // draw order: [0] is the bottom-most sprite (the stage is separate)
extern Thr **g_threads; extern int g_nthreads;
extern bool g_redraw;
extern double g_timerStart;
extern double g_frameNow;
double vm_timer(void);
void vm_reset_timer(void);
extern Str *g_answer;
extern int g_tempo;

// vm.c
bool vm_load(const char *path);
void vm_green_flag(void);
void vm_stop_all(void);
void vm_frame(void);
int vm_start_hats(int hat, uint32_t param, Target *only, int tag);
Thr *vm_start_script(Target *t, int scriptIdx, int tag);
Target *vm_find_sprite(const char *name);           // original target of a sprite by name
Target *vm_make_clone(Target *of);
void vm_delete_clone(Target *t);
void vm_stop_target_threads(Target *t, Thr *except);
void vm_target_front(Target *t);
void vm_target_back(Target *t);
void vm_target_layer(Target *t, int delta);
// The top pen layer counts as a layer among the sprites: it sits below g_targets[g_topPenAt] (-1 = not made yet).
extern int g_topPenAt;
void vm_toppen_make(void);                 // first use: at the front
void vm_toppen_frontback(bool front);
void vm_toppen_move(int delta);
double vm_now(void);                                 // seconds since boot
int vm_target_index(Target *t);
Value *vm_var(Thr *th, uint16_t ref);
List *vm_list(Thr *th, uint16_t ref);
const char *vm_str(uint32_t i);

// natives (blocks_*.c): return NR_DONE, or NR_RETRY to wait (args stay, the block runs again next turn)
enum { NR_DONE = 0, NR_RETRY = 1 };
typedef int (*NativeFn)(Thr *th, Value *a, Value *out);
extern const NativeFn NATIVES[];
extern const uint8_t NATIVE_ARGC[];

// helpers used by blocks
void list_push(List *l, Value v);
void list_clear(List *l);
Str *list_contents(List *l);
void costume_ensure(Costume *c);
void target_set_xy(Target *t, double x, double y, bool fromDrag);
void target_set_costume(Target *t, int index);
void target_set_dir(Target *t, double d);
void target_set_size(Target *t, double s);
int costume_lookup(Sprite *s, Value v, int current, bool isStage);
void stage_set_backdrop(int index, Thr *startedBy);
