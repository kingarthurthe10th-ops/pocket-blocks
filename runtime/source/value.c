#include "value.h"
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <math.h>
#include <ctype.h>

static Str *S_TRUE, *S_FALSE, *S_EMPTY;
Value V_EMPTY;

Str *str_new(const char *s, int len) {
	Str *r = (Str *)malloc(sizeof(Str) + len + 1);
	if (!r) return S_EMPTY ? S_EMPTY : NULL;
	r->rc = 1; r->len = len;
	if (s) memcpy(r->s, s, len);
	r->s[len] = 0;
	return r;
}
Str *str_cstr(const char *s) { return str_new(s, (int)strlen(s)); }
Str *str_perm(const char *s, int len) { Str *r = str_new(s, len); r->rc = -1; return r; }
void str_unref(Str *s) {
	if (s->rc < 0) return;
	if (--s->rc == 0) free(s);
}
Value v_cstr(const char *s) { return v_str(str_cstr(s)); }

__attribute__((constructor)) static void value_init(void) {
	S_TRUE = str_perm("true", 4); S_FALSE = str_perm("false", 5); S_EMPTY = str_perm("", 0);
	V_EMPTY = v_str(S_EMPTY);
}

uint32_t str_hash(const char *s, int len) {
	uint32_t h = 2166136261u;
	for (int i = 0; i < len; i++) { h ^= (uint8_t)s[i]; h *= 16777619u; }
	return h;
}

// ---- JavaScript number formatting ----
void num_to_str(double n, char *out) {
	if (isnan(n)) { strcpy(out, "NaN"); return; }
	if (isinf(n)) { strcpy(out, n > 0 ? "Infinity" : "-Infinity"); return; }
	if (n == 0) { strcpy(out, "0"); return; }
	if (fabs(n) < 1e15 && n == (double)(long long)n) { sprintf(out, "%lld", (long long)n); return; }
	char buf[48];
	int p;
	for (p = 1; p <= 17; p++) {
		snprintf(buf, sizeof buf, "%.*e", p - 1, n);
		if (strtod(buf, NULL) == n) break;
	}
	bool neg = buf[0] == '-';
	char *q = buf + (neg ? 1 : 0);
	char digits[24]; int k = 0;
	while (*q && *q != 'e') { if (*q >= '0' && *q <= '9') digits[k++] = *q; q++; }
	while (k > 1 && digits[k - 1] == '0') k--;
	digits[k] = 0;
	int e = atoi(q + 1);
	int ne = e + 1;   // position of the decimal point
	char *o = out;
	if (neg) *o++ = '-';
	if (k <= ne && ne <= 21) {
		memcpy(o, digits, k); o += k;
		for (int i = 0; i < ne - k; i++) *o++ = '0';
	} else if (0 < ne && ne <= 21) {
		memcpy(o, digits, ne); o += ne; *o++ = '.';
		memcpy(o, digits + ne, k - ne); o += k - ne;
	} else if (-6 < ne && ne <= 0) {
		*o++ = '0'; *o++ = '.';
		for (int i = 0; i < -ne; i++) *o++ = '0';
		memcpy(o, digits, k); o += k;
	} else {
		*o++ = digits[0];
		if (k > 1) { *o++ = '.'; memcpy(o, digits + 1, k - 1); o += k - 1; }
		o += sprintf(o, "e%c%d", ne - 1 >= 0 ? '+' : '-', abs(ne - 1));
	}
	*o = 0;
}

// ---- JavaScript Number(string) ----
static bool is_js_space(const unsigned char *s, int *adv) {
	if (*s == ' ' || *s == '\t' || *s == '\n' || *s == '\r' || *s == '\v' || *s == '\f') { *adv = 1; return true; }
	if (s[0] == 0xC2 && s[1] == 0xA0) { *adv = 2; return true; }
	if (s[0] == 0xEF && s[1] == 0xBB && s[2] == 0xBF) { *adv = 3; return true; }
	if (s[0] == 0xE2 && s[1] == 0x80 && (s[2] == 0xA8 || s[2] == 0xA9 || (s[2] >= 0x80 && s[2] <= 0x8A) || s[2] == 0xAF)) { *adv = 3; return true; }
	if (s[0] == 0xE3 && s[1] == 0x80 && s[2] == 0x80) { *adv = 3; return true; }
	return false;
}

static double js_str_to_num(const char *str, int len) {
	const unsigned char *s = (const unsigned char *)str, *end = s + len;
	int adv;
	while (s < end && is_js_space(s, &adv)) s += adv;
	// trim the end (ASCII + nbsp, enough in practice)
	while (end > s && (end[-1] == ' ' || end[-1] == '\t' || end[-1] == '\n' || end[-1] == '\r' || end[-1] == '\v' || end[-1] == '\f')) end--;
	while (end - s >= 2 && end[-2] == 0xC2 && end[-1] == 0xA0) end -= 2;
	int n = (int)(end - s);
	if (n == 0) return 0;
	if (n > 2 && s[0] == '0' && (s[1] | 32) == 'x') {
		double v = 0;
		for (int i = 2; i < n; i++) {
			int c = s[i], d;
			if (c >= '0' && c <= '9') d = c - '0'; else if ((c | 32) >= 'a' && (c | 32) <= 'f') d = (c | 32) - 'a' + 10; else return NAN;
			v = v * 16 + d;
		}
		return v;
	}
	if (n > 2 && s[0] == '0' && ((s[1] | 32) == 'b' || (s[1] | 32) == 'o')) {
		int base = (s[1] | 32) == 'b' ? 2 : 8;
		double v = 0;
		for (int i = 2; i < n; i++) { int d = s[i] - '0'; if (d < 0 || d >= base) return NAN; v = v * base + d; }
		return v;
	}
	int i = 0;
	bool neg = false;
	if (s[i] == '+' || s[i] == '-') { neg = s[i] == '-'; i++; }
	if (n - i == 8 && memcmp(s + i, "Infinity", 8) == 0) return neg ? -INFINITY : INFINITY;
	int digits = 0;
	while (i < n && isdigit(s[i])) { i++; digits++; }
	if (i < n && s[i] == '.') { i++; while (i < n && isdigit(s[i])) { i++; digits++; } }
	if (digits == 0) return NAN;
	if (i < n && (s[i] | 32) == 'e') {
		i++;
		if (i < n && (s[i] == '+' || s[i] == '-')) i++;
		int ed = 0;
		while (i < n && isdigit(s[i])) { i++; ed++; }
		if (ed == 0) return NAN;
	}
	if (i != n) return NAN;
	char tmp[64];
	if (n < (int)sizeof tmp) { memcpy(tmp, s, n); tmp[n] = 0; return strtod(tmp, NULL); }
	char *big = malloc(n + 1); memcpy(big, s, n); big[n] = 0;
	double r = strtod(big, NULL); free(big);
	return r;
}

double v_jsnum(Value v) {
	switch (v.t) {
	case V_NUM: return v.n;
	case V_BOOL: return v.b ? 1 : 0;
	default: return js_str_to_num(v.s->s, v.s->len);
	}
}
double v_tonum(Value v) {
	double n = v_jsnum(v);
	return isnan(n) ? 0 : n;
}
bool v_tobool(Value v) {
	switch (v.t) {
	case V_BOOL: return v.b;
	case V_NUM: return !(v.n == 0 || isnan(v.n));
	default: {
		const char *s = v.s->s;
		if (v.s->len == 0) return false;
		if (v.s->len == 1 && s[0] == '0') return false;
		if (v.s->len == 5 && strncasecmp(s, "false", 5) == 0) return false;
		return true;
	}
	}
}
Str *v_tostr(Value v) {
	switch (v.t) {
	case V_STR: return str_ref(v.s);
	case V_BOOL: return v.b ? S_TRUE : S_FALSE;
	default: { char b[40]; num_to_str(v.n, b); return str_cstr(b); }
	}
}
const char *v_cstrtmp(Value v, char *buf, int bufsz) {
	switch (v.t) {
	case V_STR: return v.s->s;
	case V_BOOL: return v.b ? "true" : "false";
	default: { char b[40]; num_to_str(v.n, b); snprintf(buf, bufsz, "%s", b); return buf; }
	}
}
bool v_is_whitespace(Value v) {
	if (v.t != V_STR) return false;
	const unsigned char *s = (const unsigned char *)v.s->s, *e = s + v.s->len;
	int adv;
	while (s < e) { if (!is_js_space(s, &adv)) return false; s += adv; }
	return true;
}
bool v_is_int(Value v) {
	if (v.t == V_NUM) return isnan(v.n) || v.n == floor(v.n);
	if (v.t == V_BOOL) return true;
	return strchr(v.s->s, '.') == NULL;
}

static int lower_c(int c) { return (c >= 'A' && c <= 'Z') ? c + 32 : c; }
int str_icmp_utf8(const char *a, const char *b) {
	const unsigned char *x = (const unsigned char *)a, *y = (const unsigned char *)b;
	for (;;) {
		int ca = *x, cb = *y;
		// Latin-1 capitals (C3 80..C3 9E) -> small (C3 A0..)
		int la = lower_c(ca), lb = lower_c(cb);
		if (ca == 0xC3 && x[1] >= 0x80 && x[1] <= 0x9E && x[1] != 0x97) la = 0x10000 + x[1] + 0x20; else if (ca == 0xC3) la = 0x10000 + x[1];
		if (cb == 0xC3 && y[1] >= 0x80 && y[1] <= 0x9E && y[1] != 0x97) lb = 0x10000 + y[1] + 0x20; else if (cb == 0xC3) lb = 0x10000 + y[1];
		if (la != lb) return la < lb ? -1 : 1;
		if (!ca) return 0;
		if (ca == 0xC3) { x++; }
		if (cb == 0xC3) { y++; }
		x++; y++;
	}
}
bool str_icontains(const char *hay, const char *needle) {
	int nl = (int)strlen(needle), hl = (int)strlen(hay);
	if (nl == 0) return true;
	for (int i = 0; i + nl <= hl; i++) {
		int j = 0;
		while (j < nl && lower_c((unsigned char)hay[i + j]) == lower_c((unsigned char)needle[j])) j++;
		if (j == nl) return true;
	}
	return false;
}

int v_compare(Value a, Value b) {
	double n1 = v_jsnum(a), n2 = v_jsnum(b);
	if (n1 == 0 && v_is_whitespace(a)) n1 = NAN;
	else if (n2 == 0 && v_is_whitespace(b)) n2 = NAN;
	if (isnan(n1) || isnan(n2)) {
		char b1[40], b2[40];
		int c = str_icmp_utf8(v_cstrtmp(a, b1, 40), v_cstrtmp(b, b2, 40));
		return c;
	}
	if (isinf(n1) && isinf(n2) && (n1 > 0) == (n2 > 0)) return 0;
	double d = n1 - n2;
	return d < 0 ? -1 : d > 0 ? 1 : 0;
}
bool v_equals(Value a, Value b) { return v_compare(a, b) == 0; }

int utf8_len(const char *s, int bytes) {
	int n = 0;
	for (int i = 0; i < bytes; i++) if (((unsigned char)s[i] & 0xC0) != 0x80) n++;
	return n;
}
int utf8_offset(const char *s, int bytes, int index) {
	int n = -1;
	for (int i = 0; i < bytes; i++) {
		if (((unsigned char)s[i] & 0xC0) != 0x80) { n++; if (n == index) return i; }
	}
	return bytes;
}
