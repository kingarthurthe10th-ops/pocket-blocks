// Scratch values: numbers, strings and booleans, with Scratch's own casting rules.
#pragma once
#include <stdint.h>
#include <stdbool.h>

typedef struct Str {
	int rc;          // reference count; < 0 means permanent (never freed)
	int len;         // bytes, not counting the terminating 0
	char s[];        // UTF-8, 0-terminated
} Str;

enum { V_NUM = 0, V_STR = 1, V_BOOL = 2 };

typedef struct Value {
	uint8_t t;
	union { double n; Str *s; int b; };
} Value;

Str *str_new(const char *s, int len);
Str *str_cstr(const char *s);
Str *str_perm(const char *s, int len);   // never freed (constants)
static inline Str *str_ref(Str *s) { if (s->rc >= 0) s->rc++; return s; }
void str_unref(Str *s);

static inline Value v_num(double n) { Value v; v.t = V_NUM; v.n = n; return v; }
static inline Value v_bool(bool b) { Value v; v.t = V_BOOL; v.b = b ? 1 : 0; return v; }
static inline Value v_str(Str *s) { Value v; v.t = V_STR; v.s = s; return v; }   // takes ownership of one reference
Value v_cstr(const char *s);
extern Value V_EMPTY;   // "" (permanent)

static inline Value v_retain(Value v) { if (v.t == V_STR) str_ref(v.s); return v; }
static inline void v_release(Value v) { if (v.t == V_STR) str_unref(v.s); }

double v_tonum(Value v);              // Scratch Cast.toNumber (NaN -> 0)
double v_jsnum(Value v);              // JavaScript Number() (may be NaN)
bool v_tobool(Value v);
Str *v_tostr(Value v);                // new reference
const char *v_cstrtmp(Value v, char *buf, int bufsz);   // pointer valid while v lives (or into buf)
int v_compare(Value a, Value b);      // Cast.compare sign
bool v_equals(Value a, Value b);
bool v_is_int(Value v);               // Cast.isInt
bool v_is_whitespace(Value v);
void num_to_str(double n, char *out);  // JavaScript Number.prototype.toString
int utf8_len(const char *s, int bytes);
int utf8_offset(const char *s, int bytes, int index);  // byte offset of the codepoint at index (0-based), or bytes
int str_icmp_utf8(const char *a, const char *b);         // case-insensitive (ASCII + Latin-1 letters)
bool str_icontains(const char *hay, const char *needle);
uint32_t str_hash(const char *s, int len);
