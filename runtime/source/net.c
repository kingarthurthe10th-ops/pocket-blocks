// Networking for games: web requests (curl), and rooms where players send each other messages and shared values.
// Three ways to connect use one packet format: nearby (3DS local wireless), same Wi-Fi (UDP) and online (TCP relay).
// Online rooms also try direct links between players (peer-to-peer, UDP hole punching through home routers);
// players who can't reach each other directly keep going through the relay.
// The editor's PC player speaks the same protocol (app/net), so a PC and 3DSes can share a Wi-Fi or online room.
#include "net.h"
#include <3ds.h>
#include <curl/curl.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <netdb.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <malloc.h>
#include <math.h>

#define LAN_PORT 47810
#define ONLINE_PORT 47820
#define UDS_COMMID 0x2F3B4C10
#define UDS_CHANNEL 1
#define MAXP 16
#define HDR 8
#define MAGIC0 'P'
#define MAGIC1 'B'

enum { PK_HELLO = 1, PK_WELCOME, PK_JOIN, PK_LEAVE, PK_MSG, PK_SHARED, PK_PING, PK_BYE, PK_ACK, PK_ERROR,
	PK_CREATE = 20, PK_JOINROOM, PK_LIST, PK_ROOMS,
	PK_UDPHELLO, PK_P2PINFO, PK_UDPOK, PK_PEERADDR, PK_PUNCH, PK_PUNCHACK, PK_PONG };
enum { FL_RELIABLE = 1 };

const char *n3ds_username(void);

// ---------------------------------------------------------------- state
typedef struct {
	bool used;
	char name[32];
	struct sockaddr_in addr;     // wifi
	double lastSeen, lastPing;
	uint16_t seq;                // next reliable seq to them
	uint16_t seen[64]; int seenPos;
	struct { bool used; uint16_t seq; double next; int tries; int len; uint8_t data[1480]; } pend[24];
	double rtt;                                 // ping in ms (smoothed), 0 = not known yet
	// online rooms: the direct link
	struct sockaddr_in cand[2]; int ncand;      // public and home-network address, from the relay
	struct sockaddr_in daddr; bool hasAddr;     // where their direct packets come from
	bool direct;                                // and ours reach them (they answered)
	double dseen, punchUntil, nextPunch, nextRetry;
	uint16_t shSeq; bool haveShSeq;             // newest shared values seen: they can arrive both ways
	uint16_t msgSeen[32]; int msgSeenPos;       // messages seen: a resend can arrive both ways
} Peer;

typedef struct { Str *name; Value v; bool dirty; } SharedVal;
typedef struct { SharedVal *v; int n, cap; } SharedTab;

static bool s_soc, s_udsInit;
static int s_mode;
static bool s_host, s_connected;
static int s_me;
static Peer s_peers[MAXP + 1];
static SharedTab s_shared[MAXP + 1];
static double s_lastSharedSend, s_lastFullShared;
static uint32_t s_gameHash;
static char s_room[64];
static char s_server[128];
static int s_udp = -1, s_tcp = -1;
static uint8_t s_tcpBuf[70000]; static int s_tcpLen;
static udsBindContext s_bind;
static uint16_t s_udsLastMask;
static int s_httpStatus;
// direct links (online rooms)
static bool s_p2pOn;                      // this room tries them (3DS game settings can turn them off)
static uint32_t s_token, s_roomKey;       // from the relay: how I report myself over UDP, the room's punch key
static struct sockaddr_in s_srvUdp; static bool s_haveSrv, s_udpOk;
static double s_lastUdpHello; static int s_udpHelloTries;
static uint16_t s_msgId, s_shSeqOut;

// rooms found
typedef struct { char name[64]; struct sockaddr_in addr; udsNetworkStruct uds; int players; } Room;
static Room s_rooms[32]; static int s_nrooms;

// events for hats
typedef struct { uint32_t seq; uint8_t kind; uint8_t from; Str *text; } Ev;
#define NEV 256
static Ev s_ev[NEV]; static uint32_t s_evSeq;   // s_ev[seq % NEV]
static Value s_lastMsg; static int s_lastFrom;

// ---------------------------------------------------------------- worker thread
typedef void (*JobFn)(void *);
static Thread s_worker; static LightEvent s_wake; static volatile bool s_quit;
static JobFn s_jobFn; static void *s_jobArg; static volatile bool s_jobBusy;

static void worker_main(void *arg) {
	(void)arg;
	while (!s_quit) {
		LightEvent_Wait(&s_wake);
		if (s_quit) break;
		if (s_jobFn) s_jobFn(s_jobArg);
		s_jobFn = NULL;
		s_jobBusy = false;
	}
}
static bool job_start(JobFn fn, void *arg) {
	if (s_jobBusy) return false;
	s_jobFn = fn; s_jobArg = arg; s_jobBusy = true;
	LightEvent_Signal(&s_wake);
	return true;
}

void net_init(void) {
	s_lastMsg = V_EMPTY;
	uint32_t h = 2166136261u;
	for (const char *p = P.title ? P.title->s : ""; *p; p++) { h ^= (uint8_t)*p; h *= 16777619u; }
	s_gameHash = h;
	snprintf(s_server, sizeof s_server, "%s", P.server && P.server->len ? P.server->s : "");
	LightEvent_Init(&s_wake, RESET_ONESHOT);
	s32 prio = 0x30; svcGetThreadPriority(&prio, CUR_THREAD_HANDLE);
	s_worker = threadCreate(worker_main, NULL, 64 * 1024, prio + 1, -2, false);
}

static bool soc_up(void) {
	if (s_soc) return true;
	u32 *mem = memalign(0x1000, 0x100000);
	if (!mem) return false;
	if (R_FAILED(socInit(mem, 0x100000))) { free(mem); return false; }
	curl_global_init(CURL_GLOBAL_DEFAULT);
	s_soc = true;
	return true;
}

void net_exit(void) {
	net_leave();
	s_quit = true;
	LightEvent_Signal(&s_wake);
	// a worker still busy (a slow download) keeps its services: freeing them under it crashes on close
	bool joined = !s_worker || R_SUCCEEDED(threadJoin(s_worker, 2000000000ULL));
	if (s_worker && joined) threadFree(s_worker);
	if (!joined) return;
	if (s_udsInit) udsExit();
	if (s_soc) { curl_global_cleanup(); socExit(); }
}

int net_mode_from(const char *s) {
	if (!strcasecmp(s, "nearby") || !strcasecmp(s, "local wireless") || !strcasecmp(s, "local")) return NETMODE_NEARBY;
	if (!strcasecmp(s, "online") || !strcasecmp(s, "internet")) return NETMODE_ONLINE;
	return NETMODE_WIFI;
}

// ---------------------------------------------------------------- events
static void push_event(int kind, int from, const char *text, int len) {
	uint32_t seq = ++s_evSeq;
	Ev *e = &s_ev[seq % NEV];
	if (e->text) str_unref(e->text);
	e->seq = seq; e->kind = kind; e->from = from;
	e->text = text ? str_new(text, len) : NULL;
	if (kind == NETEV_MSG) { v_release(s_lastMsg); s_lastMsg = v_str(str_new(text, len)); s_lastFrom = from; }
}
static int hat_of_kind(int k) { return k == NETEV_MSG ? HAT_NET_MESSAGE : k == NETEV_JOIN ? HAT_NET_JOIN : HAT_NET_LEAVE; }
static Ev *next_event(uint32_t after, int hat) {
	uint32_t from = after + 1;
	if (s_evSeq >= NEV && from <= s_evSeq - NEV) from = s_evSeq - NEV + 1;
	for (uint32_t q = from; q <= s_evSeq; q++) {
		Ev *e = &s_ev[q % NEV];
		if (e->seq == q && hat_of_kind(e->kind) == hat) return e;
	}
	return NULL;
}
static void apply_event(Thr *th, Ev *e) {
	v_release(th->netMsg);
	th->netMsg = e->text ? v_str(str_ref(e->text)) : V_EMPTY;
	th->netSender = e->from;
	th->hatPlayer = e->from;
}
// events handed out up to the end of the last dispatch; a script seen for the first time
// starts from there, so it still gets events that arrived this frame
static uint32_t s_evDispatched;
static void ensure_seq(Target *t) {
	if (t->netSeq) return;
	int n = t->spr->nscripts ? t->spr->nscripts : 1;
	t->netSeq = malloc(sizeof(uint32_t) * n);
	for (int i = 0; i < n; i++) t->netSeq[i] = s_evDispatched;
}

// a finished hat thread picks up the next event for its script
bool net_thread_continue(Thr *th) {
	Script *sc = &th->t->spr->scripts[th->script];
	if (sc->hat != HAT_NET_MESSAGE && sc->hat != HAT_NET_JOIN && sc->hat != HAT_NET_LEAVE) return false;
	if (++th->bs.j > 64) return false;   // plenty for one frame; the rest start next frame
	ensure_seq(th->t);
	Ev *e = next_event(th->t->netSeq[th->script], sc->hat);
	if (!e) return false;
	th->t->netSeq[th->script] = e->seq;
	for (int i = 0; i < th->sp; i++) v_release(th->stack[i]);
	th->sp = 0; th->fp = 0; th->pc = th->startPc;
	apply_event(th, e);
	return true;
}

static void dispatch_events(void) {
	if (!s_evSeq) return;
	for (int k = g_ntargets; k >= 0; k--) {
		Target *t = k == g_ntargets ? g_stage : g_targets[k];
		Sprite *s = t->spr;
		for (int si = 0; si < s->nscripts; si++) {
			int hat = s->scripts[si].hat;
			if (hat != HAT_NET_MESSAGE && hat != HAT_NET_JOIN && hat != HAT_NET_LEAVE) continue;
			ensure_seq(t);
			bool running = false;
			for (int i = 0; i < g_nthreads; i++) if (g_threads[i]->t == t && g_threads[i]->script == si && g_threads[i]->status != TH_DONE) { running = true; break; }
			if (running) continue;
			Ev *e = next_event(t->netSeq[si], hat);
			if (!e) continue;
			t->netSeq[si] = e->seq;
			Thr *th = vm_start_script(t, si, 0);
			if (th) apply_event(th, e);
		}
	}
	s_evDispatched = s_evSeq;
}

Value net_last_message(void) { return v_retain(s_lastMsg); }
int net_last_sender(void) { return s_lastFrom; }

// ---------------------------------------------------------------- shared values
static SharedVal *shared_find(int p, const char *name, bool make) {
	SharedTab *t = &s_shared[p];
	for (int i = 0; i < t->n; i++) if (!strcmp(t->v[i].name->s, name)) return &t->v[i];
	if (!make) return NULL;
	if (t->n == t->cap) { t->cap = t->cap ? t->cap * 2 : 8; t->v = realloc(t->v, sizeof(SharedVal) * t->cap); }
	SharedVal *v = &t->v[t->n++];
	v->name = str_cstr(name); v->v = V_EMPTY; v->dirty = false;
	return v;
}
static void shared_clear(int p) {
	SharedTab *t = &s_shared[p];
	for (int i = 0; i < t->n; i++) { str_unref(t->v[i].name); v_release(t->v[i].v); }
	t->n = 0;
}
void net_set_shared(const char *name, Value v) {
	int me = s_connected ? s_me : 0;
	SharedVal *sv = shared_find(me, name, true);
	char a[48], b[48];
	if (!strcmp(v_cstrtmp(sv->v, a, 48), v_cstrtmp(v, b, 48)) && sv->v.t == v.t) return;
	v_release(sv->v); sv->v = v_retain(v); sv->dirty = true;
}
Value net_get_shared(const char *name, int player) {
	if (player < 0 || player > MAXP) return V_EMPTY;
	if (s_connected && player == s_me) player = s_me;
	SharedVal *sv = shared_find(player, name, false);
	if (!sv && (!s_connected || player == s_me)) sv = shared_find(0, name, false);
	return sv ? v_retain(sv->v) : V_EMPTY;
}

// ---------------------------------------------------------------- packets
static int pk_build(uint8_t *buf, int type, int from, int to, int flags, uint16_t seq, const void *payload, int len) {
	int max = s_mode == NETMODE_ONLINE ? 65000 : 1400;
	if (len > max) len = max;
	buf[0] = MAGIC0; buf[1] = MAGIC1;
	buf[2] = type; buf[3] = from; buf[4] = to; buf[5] = flags;
	buf[6] = seq & 255; buf[7] = seq >> 8;
	buf[8] = len & 255; buf[9] = (len >> 8) & 255;
	if (len) memcpy(buf + HDR + 2, payload, len);
	return HDR + 2 + len;
}
#define PKH (HDR + 2)

static bool same_addr(const struct sockaddr_in *a, const struct sockaddr_in *b) {
	return a->sin_addr.s_addr == b->sin_addr.s_addr && a->sin_port == b->sin_port;
}
static void udp_to(const struct sockaddr_in *a, const uint8_t *b, int n) {
	if (s_udp >= 0) sendto(s_udp, b, n, 0, (const struct sockaddr *)a, sizeof *a);
}
static bool is_direct(int i) {
	return s_mode == NETMODE_ONLINE && i >= 1 && i <= MAXP && s_peers[i].used && s_peers[i].direct && s_peers[i].hasAddr;
}
static uint32_t now_ms(void) { return (uint32_t)(uint64_t)(vm_now() * 1000.0); }

static void raw_send(int peer, const uint8_t *buf, int len) {
	switch (s_mode) {
	case NETMODE_NEARBY:
		udsSendTo(peer == 0 ? UDS_BROADCAST_NETWORKNODEID : peer, UDS_CHANNEL, UDS_SENDFLAG_Default, buf, len);
		break;
	case NETMODE_WIFI:
		if (s_udp >= 0 && peer >= 1 && peer <= MAXP && s_peers[peer].used)
			sendto(s_udp, buf, len, 0, (struct sockaddr *)&s_peers[peer].addr, sizeof(struct sockaddr_in));
		break;
	case NETMODE_ONLINE:
		if (s_tcp >= 0) {
			uint8_t hdr[4] = { len & 255, (len >> 8) & 255, (len >> 16) & 255, 0 };
			send(s_tcp, hdr, 4, 0);
			int off = 0;
			while (off < len) { int r = send(s_tcp, buf + off, len - off, 0); if (r <= 0) { if (errno == EAGAIN) { svcSleepThread(1000000); continue; } break; } off += r; }
		}
		break;
	}
}

// sends a packet to one peer (wifi: reliable types get resent until acknowledged)
static void send_pk(int peer, int type, int from, int to, const void *payload, int len, bool reliable) {
	uint8_t buf[1480];
	uint8_t *big = NULL, *b = buf;
	if (len + PKH > (int)sizeof buf) { big = malloc(len + PKH); b = big; }
	uint16_t seq = 0; int flags = 0;
	if (reliable && s_mode == NETMODE_WIFI && peer >= 1 && peer <= MAXP) {
		Peer *p = &s_peers[peer];
		seq = ++p->seq; if (!seq) seq = ++p->seq;
		flags = FL_RELIABLE;
	}
	int n = pk_build(b, type, from, to, flags, seq, payload, len);
	raw_send(peer, b, n);
	if (flags & FL_RELIABLE) {
		Peer *p = &s_peers[peer];
		for (int i = 0; i < 24; i++) if (!p->pend[i].used && n <= 1480) {
			p->pend[i].used = true; p->pend[i].seq = seq; p->pend[i].tries = 0; p->pend[i].next = vm_now() + 0.25;
			p->pend[i].len = n; memcpy(p->pend[i].data, b, n);
			break;
		}
	}
	free(big);
}

// online: sends a packet through the relay to the players in `mask` (bit i = player i).
// Shared values and pings ("fast") go over UDP when the relay can hear us there, everything else over TCP.
static void relay_to(uint32_t mask, int type, int to, const void *payload, int len, uint16_t seq, bool fast) {
	int others = 0, need = 0;
	for (int i = 1; i <= MAXP; i++) if (s_peers[i].used && i != s_me) { others++; if (mask & (1u << i)) need++; }
	if (!need) return;
	bool udp = fast && s_udpOk && s_haveSrv && s_udp >= 0 && len <= 1400;
	uint8_t buf[1480];
	uint8_t *big = NULL, *b = buf;
	if (len + PKH > (int)sizeof buf) { big = malloc(len + PKH); b = big; }
	for (int i = 0; i <= MAXP; i++) {
		int dest;
		if (to != 0 || need == others) { if (i) break; dest = to; }    // one packet does it
		else { if (!i || !(mask & (1u << i))) continue; dest = i; }    // one per player
		int n = pk_build(b, type, s_me, dest, 0, seq, payload, len);
		if (udp) udp_to(&s_srvUdp, b, n); else raw_send(0, b, n);
	}
	free(big);
}

// online: a message straight to a player, resent until they confirm it (see net_update)
static bool direct_reliable(int peer, int type, int to, const void *payload, int len, uint16_t seq) {
	Peer *p = &s_peers[peer];
	if (len + PKH > 1480) return false;
	int slot = -1;
	for (int i = 0; i < 24; i++) if (!p->pend[i].used) { slot = i; break; }
	if (slot < 0) return false;
	int n = pk_build(p->pend[slot].data, type, s_me, to, FL_RELIABLE, seq, payload, len);
	p->pend[slot].used = true; p->pend[slot].seq = seq; p->pend[slot].tries = 0;
	p->pend[slot].next = vm_now() + 0.2; p->pend[slot].len = n;
	udp_to(&p->daddr, p->pend[slot].data, n);
	return true;
}
// the direct link to a player stopped working: what is still unconfirmed goes through the relay
static void direct_down(int peer) {
	Peer *p = &s_peers[peer];
	p->direct = false;
	p->nextRetry = vm_now() + 10;
	for (int i = 0; i < 24; i++) {
		if (!p->pend[i].used) continue;
		p->pend[i].used = false;
		uint8_t *d = p->pend[i].data;
		relay_to(1u << peer, d[2], peer, d + PKH, p->pend[i].len - PKH, d[6] | (d[7] << 8), false);
	}
}

static int player_count_raw(void) { int n = 0; for (int i = 1; i <= MAXP; i++) if (s_peers[i].used) n++; return n; }

static void welcome_payload(uint8_t *out, int *len, int you) {
	int o = 0;
	out[o++] = you;
	out[o++] = player_count_raw();
	for (int i = 1; i <= MAXP; i++) if (s_peers[i].used) {
		int nl = (int)strlen(s_peers[i].name);
		out[o++] = i; out[o++] = nl; memcpy(out + o, s_peers[i].name, nl); o += nl;
	}
	*len = o;
}

static void host_add_peer(int num, const char *name) {
	Peer *p = &s_peers[num];
	bool fresh = !p->used;
	p->used = true;
	snprintf(p->name, sizeof p->name, "%s", name && *name ? name : "Player");
	p->lastSeen = vm_now();
	if (!fresh) return;
	uint8_t pl[600]; int len;
	welcome_payload(pl, &len, num);
	send_pk(num, PK_WELCOME, 1, num, pl, len, true);
	uint8_t j[40]; int nl = (int)strlen(p->name);
	j[0] = num; memcpy(j + 1, p->name, nl);
	for (int i = 2; i <= MAXP; i++) if (i != num && s_peers[i].used) send_pk(i, PK_JOIN, 1, i, j, nl + 1, true);
	push_event(NETEV_JOIN, num, p->name, nl);
}
static void peer_gone(int num) {
	if (num < 1 || num > MAXP || !s_peers[num].used) return;
	Peer *p = &s_peers[num];
	int nl = (int)strlen(p->name);
	push_event(NETEV_LEAVE, num, p->name, nl);
	memset(p, 0, sizeof *p);
	shared_clear(num);
	if (s_host) {
		uint8_t b = num;
		for (int i = 2; i <= MAXP; i++) if (s_peers[i].used) send_pk(i, PK_LEAVE, 1, i, &b, 1, true);
	}
}

static void apply_shared(int from, const uint8_t *d, int len) {
	int o = 0;
	while (o + 3 <= len) {
		int nl = d[o++];
		if (o + nl + 2 > len) break;
		char name[256]; memcpy(name, d + o, nl); name[nl] = 0; o += nl;
		int vl = d[o] | (d[o + 1] << 8); o += 2;
		if (o + vl > len) break;
		SharedVal *sv = shared_find(from, name, true);
		v_release(sv->v);
		sv->v = v_str(str_new((const char *)d + o, vl));
		o += vl;
	}
}

static void handle(int src, const uint8_t *b, int n) {
	if (n < PKH || b[0] != MAGIC0 || b[1] != MAGIC1) return;
	int type = b[2], from = b[3], to = b[4], flags = b[5];
	uint16_t seq = b[6] | (b[7] << 8);
	int len = b[8] | (b[9] << 8);
	if (s_mode == NETMODE_ONLINE) len = n - PKH;
	if (len > n - PKH) len = n - PKH;
	const uint8_t *d = b + PKH;
	if (s_mode == NETMODE_NEARBY && src >= 1) from = src;     // trust the radio's node id
	if (s_mode == NETMODE_ONLINE && src >= 1) from = src;     // a direct packet: we know who sent it
	if (src >= 1 && src <= MAXP) s_peers[src].lastSeen = vm_now();
	if ((flags & FL_RELIABLE) && s_mode == NETMODE_WIFI && src >= 1 && src <= MAXP) {
		uint8_t ack[2] = { seq & 255, seq >> 8 };
		send_pk(src, PK_ACK, s_me, src, ack, 2, false);
		Peer *p = &s_peers[src];
		for (int i = 0; i < 64; i++) if (p->seen[i] == seq) return;   // duplicate
		p->seen[p->seenPos] = seq; p->seenPos = (p->seenPos + 1) % 64;
	}
	switch (type) {
	case PK_ACK:
		if (src >= 1 && src <= MAXP && len >= 2) {
			uint16_t s = d[0] | (d[1] << 8);
			for (int i = 0; i < 24; i++) if (s_peers[src].pend[i].used && s_peers[src].pend[i].seq == s) s_peers[src].pend[i].used = false;
		}
		break;
	case PK_WELCOME:
		if (len < 2) break;
		s_me = d[0];
		{
			int cnt = d[1], o = 2;
			for (int k = 0; k < cnt && o + 2 <= len; k++) {
				int num = d[o++], nl = d[o++];
				if (num >= 1 && num <= MAXP) {
					s_peers[num].used = true;
					int c = nl < 31 ? nl : 31; memcpy(s_peers[num].name, d + o, c); s_peers[num].name[c] = 0;
					s_peers[num].lastSeen = vm_now();
				}
				o += nl;
			}
		}
		// what I set before joining becomes mine
		if (s_shared[0].n) {
			for (int i = 0; i < s_shared[0].n; i++) { SharedVal *v = shared_find(s_me, s_shared[0].v[i].name->s, true); v_release(v->v); v->v = v_retain(s_shared[0].v[i].v); v->dirty = true; }
		}
		s_connected = true;
		break;
	case PK_JOIN:
		if (len >= 1 && d[0] >= 1 && d[0] <= MAXP && d[0] != s_me) {
			Peer *p = &s_peers[d[0]];
			bool fresh = !p->used;
			p->used = true;
			int c = len - 1 < 31 ? len - 1 : 31; memcpy(p->name, d + 1, c); p->name[c] = 0;
			if (fresh) push_event(NETEV_JOIN, d[0], p->name, c);
		}
		break;
	case PK_LEAVE:
		if (len >= 1) peer_gone(d[0]);
		break;
	case PK_ERROR:
		s_connected = false;
		break;
	case PK_PING:
		// answer with the same time stamp, the same way it came
		if (len >= 4) {
			if (s_mode == NETMODE_ONLINE) {
				if (from < 1 || from > MAXP || from == s_me) break;
				if (src >= 1) { uint8_t pk[32]; int m = pk_build(pk, PK_PONG, s_me, from, 0, 0, d, 4); udp_to(&s_peers[src].daddr, pk, m); }
				else relay_to(1u << from, PK_PONG, from, d, 4, 0, true);
			} else if (src >= 1 && src <= MAXP) send_pk(src, PK_PONG, s_me, src, d, 4, false);
		}
		break;
	case PK_PONG: {
		int who = s_mode == NETMODE_ONLINE ? from : src;
		if (len < 4 || who < 1 || who > MAXP || !s_peers[who].used) break;
		uint32_t t; memcpy(&t, d, 4);
		double ms = (double)(uint32_t)(now_ms() - t);
		if (ms > 30000) break;
		Peer *p = &s_peers[who];
		p->rtt = p->rtt > 0 ? p->rtt * 0.7 + ms * 0.3 : (ms < 1 ? 1 : ms);
		break;
	}
	case PK_BYE:
		if (s_host) peer_gone(src);
		else if (s_mode == NETMODE_ONLINE ? src == 0 : src == 1) { s_connected = false; }
		break;
	case PK_P2PINFO:
		if (s_mode != NETMODE_ONLINE || src != 0 || len < 8 || !s_p2pOn) break;
		memcpy(&s_token, d, 4); memcpy(&s_roomKey, d + 4, 4);
		if (s_udp < 0) {
			s_udp = socket(AF_INET, SOCK_DGRAM, 0);
			if (s_udp >= 0) {
				struct sockaddr_in a; memset(&a, 0, sizeof a);
				a.sin_family = AF_INET; a.sin_port = 0; a.sin_addr.s_addr = INADDR_ANY;
				if (bind(s_udp, (struct sockaddr *)&a, sizeof a) < 0) { close(s_udp); s_udp = -1; }
				else fcntl(s_udp, F_SETFL, fcntl(s_udp, F_GETFL, 0) | O_NONBLOCK);
			}
		}
		s_udpOk = false; s_udpHelloTries = 0; s_lastUdpHello = 0;   // report myself in net_update
		break;
	case PK_PEERADDR: {
		if (s_mode != NETMODE_ONLINE || src != 0 || len < 13 || !s_p2pOn || s_udp < 0) break;
		int num = d[0];
		if (num < 1 || num > MAXP || num == s_me || !s_peers[num].used) break;
		Peer *p = &s_peers[num];
		memset(p->cand, 0, sizeof p->cand);
		p->cand[0].sin_family = AF_INET; memcpy(&p->cand[0].sin_addr.s_addr, d + 1, 4); p->cand[0].sin_port = htons(d[5] | (d[6] << 8));
		p->ncand = 1;
		uint32_t lip; memcpy(&lip, d + 7, 4);
		int lport = d[11] | (d[12] << 8);
		if (lip && lport) {
			p->cand[1].sin_family = AF_INET; p->cand[1].sin_addr.s_addr = lip; p->cand[1].sin_port = htons(lport);
			if (!same_addr(&p->cand[0], &p->cand[1])) p->ncand = 2;
		}
		p->punchUntil = vm_now() + 6; p->nextPunch = 0; p->nextRetry = 0;
		break;
	}
	case PK_HELLO:
		if (s_host && s_mode == NETMODE_WIFI) {
			// src is the peer slot reserved for this address in recv_wifi
			char name[32]; int c = len < 31 ? len : 31; memcpy(name, d, c); name[c] = 0;
			host_add_peer(src, name);
		}
		break;
	case PK_MSG:
	case PK_SHARED:
		if (s_mode == NETMODE_ONLINE && seq && from >= 1 && from <= MAXP) {
			Peer *p = &s_peers[from];
			if (type == PK_MSG) {
				bool dup = false;
				for (int i = 0; i < 32; i++) if (p->msgSeen[i] == seq) dup = true;
				if (dup) break;
				p->msgSeen[p->msgSeenPos] = seq; p->msgSeenPos = (p->msgSeenPos + 1) % 32;
			} else {
				int16_t age = (int16_t)(seq - p->shSeq);
				if (p->haveShSeq && age <= 0 && age > -1000) break;   // older than what we have
				p->shSeq = seq; p->haveShSeq = true;
			}
		}
		if (type == PK_MSG && (to == 0 || to == s_me)) push_event(NETEV_MSG, from, (const char *)d, len);
		if (type == PK_SHARED) apply_shared(from, d, len);
		if (s_host) {
			for (int i = 2; i <= MAXP; i++) {
				if (!s_peers[i].used || i == from) continue;
				if (type == PK_MSG && to != 0 && to != i) continue;
				send_pk(i, type, from, to, d, len, type == PK_MSG);
			}
		}
		break;
	case PK_ROOMS: {
		s_nrooms = 0;
		int o = 0;
		while (o < len && s_nrooms < 31) {
			int e = o; while (e < len && d[e] != '\n') e++;
			if (e > o) { int c = e - o < 63 ? e - o : 63; memcpy(s_rooms[s_nrooms].name, d + o, c); s_rooms[s_nrooms].name[c] = 0; s_nrooms++; }
			o = e + 1;
		}
		s_rooms[31].players = -1;   // marks "list arrived"
		break;
	}
	}
}

// ---------------------------------------------------------------- transports: receive
static void recv_wifi(void) {
	if (s_udp < 0) return;
	uint8_t buf[1500];
	for (int guard = 0; guard < 200; guard++) {
		struct sockaddr_in from; socklen_t fl = sizeof from;
		int n = recvfrom(s_udp, buf, sizeof buf, 0, (struct sockaddr *)&from, &fl);
		if (n <= 0) break;
		// discovery
		if (n >= 8 && !memcmp(buf, "PBKQ", 4)) {
			uint32_t h; memcpy(&h, buf + 4, 4);
			if (s_host && h == s_gameHash) {
				uint8_t r[80]; memcpy(r, "PBKR", 4); memcpy(r + 4, &s_gameHash, 4);
				r[8] = player_count_raw();
				int rl = (int)strlen(s_room); memcpy(r + 9, s_room, rl);
				sendto(s_udp, r, 9 + rl, 0, (struct sockaddr *)&from, fl);
			}
			continue;
		}
		if (n >= 9 && !memcmp(buf, "PBKR", 4)) {
			uint32_t h; memcpy(&h, buf + 4, 4);
			if (h != s_gameHash || s_nrooms >= 31) continue;
			char name[64]; int c = n - 9 < 63 ? n - 9 : 63; memcpy(name, buf + 9, c); name[c] = 0;
			bool dup = false;
			for (int i = 0; i < s_nrooms; i++) if (!strcmp(s_rooms[i].name, name)) dup = true;
			if (!dup) { snprintf(s_rooms[s_nrooms].name, 64, "%s", name); s_rooms[s_nrooms].addr = from; s_rooms[s_nrooms].players = buf[8]; s_nrooms++; }
			continue;
		}
		if (n < PKH || buf[0] != MAGIC0) continue;
		// which peer?
		int src = -1;
		for (int i = 1; i <= MAXP; i++)
			if (s_peers[i].used && s_peers[i].addr.sin_addr.s_addr == from.sin_addr.s_addr && s_peers[i].addr.sin_port == from.sin_port) { src = i; break; }
		if (src < 0 && s_host && buf[2] == PK_HELLO) {
			for (int i = 2; i <= MAXP; i++) if (!s_peers[i].used) { src = i; break; }
			if (src < 0) { uint8_t e[64]; int l = pk_build(e, PK_ERROR, 1, 0, 0, 0, "full", 4); sendto(s_udp, e, l, 0, (struct sockaddr *)&from, fl); continue; }
			memset(&s_peers[src], 0, sizeof(Peer));
			s_peers[src].addr = from;
			int len = buf[8] | (buf[9] << 8); if (len > n - PKH) len = n - PKH;
			char name[32]; int c = len < 31 ? len : 31; memcpy(name, buf + PKH, c); name[c] = 0;
			if (!name[0]) snprintf(name, sizeof name, "Player %d", src);
			host_add_peer(src, name);   // welcomes it and tells the others
			handle(src, buf, n);        // acknowledges the hello
			continue;
		}
		if (src < 0 && !s_host && s_peers[1].addr.sin_addr.s_addr == from.sin_addr.s_addr) src = 1;
		if (src < 0) continue;
		handle(src, buf, n);
	}
}

static void recv_uds(void) {
	uint8_t buf[UDS_DATAFRAME_MAXSIZE];
	for (int guard = 0; guard < 200; guard++) {
		size_t n = 0; u16 src = 0;
		if (R_FAILED(udsPullPacket(&s_bind, buf, sizeof buf, &n, &src)) || n == 0) break;
		handle(src, buf, (int)n);
	}
	udsConnectionStatus st;
	if (R_SUCCEEDED(udsGetConnectionStatus(&st))) {
		uint16_t mask = st.node_bitmask;
		if (s_host) {
			for (int i = 2; i <= MAXP; i++) {
				bool now = mask & (1 << (i - 1)), was = s_udsLastMask & (1 << (i - 1));
				if (now && !was) {
					udsNodeInfo ni; char name[64] = "Player";
					if (R_SUCCEEDED(udsGetNodeInformation(i, &ni))) udsGetNodeInfoUsername(&ni, name);
					s_peers[i].used = false;
					host_add_peer(i, name);
				} else if (!now && was) peer_gone(i);
			}
		} else {
			if (!(mask & 1) && s_connected) { s_connected = false; for (int i = 1; i <= MAXP; i++) if (i != s_me) peer_gone(i); }
			if (!s_me && st.cur_NetworkNodeID) s_me = st.cur_NetworkNodeID;
		}
		s_udsLastMask = mask;
	}
}

// online rooms: UDP from the relay (introductions, fallback traffic) and direct packets from other players
static void recv_p2p(void) {
	if (s_udp < 0) return;
	uint8_t buf[1500];
	for (int guard = 0; guard < 200; guard++) {
		struct sockaddr_in from; socklen_t fl = sizeof from;
		int n = recvfrom(s_udp, buf, sizeof buf, 0, (struct sockaddr *)&from, &fl);
		if (n <= 0) break;
		if (n < PKH || buf[0] != MAGIC0 || buf[1] != MAGIC1) continue;
		int type = buf[2];
		if (s_haveSrv && same_addr(&from, &s_srvUdp)) {
			if (type == PK_UDPOK) s_udpOk = true;
			else if (type == PK_SHARED || type == PK_PING || type == PK_PONG) handle(0, buf, n);
			continue;
		}
		if (type == PK_PUNCH || type == PK_PUNCHACK) {
			if (n < PKH + 6) continue;
			uint32_t key; memcpy(&key, buf + PKH, 4);
			int pf = buf[PKH + 4], pt = buf[PKH + 5];
			if (!s_roomKey || key != s_roomKey || pt != s_me || pf < 1 || pf > MAXP || pf == s_me || !s_peers[pf].used) continue;
			Peer *p = &s_peers[pf];
			p->daddr = from; p->hasAddr = true; p->dseen = vm_now();
			if (type == PK_PUNCH) {
				uint8_t pl[6]; memcpy(pl, &s_roomKey, 4); pl[4] = s_me; pl[5] = pf;
				uint8_t pk[32]; int m = pk_build(pk, PK_PUNCHACK, s_me, pf, 0, 0, pl, 6);
				udp_to(&from, pk, m);
			} else p->direct = true;
			continue;
		}
		// anything else must come from a player's direct address, and only game traffic is taken that way
		if (type != PK_MSG && type != PK_SHARED && type != PK_PING && type != PK_PONG && type != PK_ACK) continue;
		int src = -1;
		for (int i = 1; i <= MAXP; i++)
			if (s_peers[i].used && s_peers[i].hasAddr && same_addr(&s_peers[i].daddr, &from)) { src = i; break; }
		if (src < 0 || src == s_me) continue;
		Peer *p = &s_peers[src];
		p->dseen = vm_now();
		p->direct = true;           // they only send directly once our packets reach them
		if (buf[5] & FL_RELIABLE) {
			uint8_t ack[2] = { buf[6], buf[7] };
			uint8_t pk[32]; int m = pk_build(pk, PK_ACK, s_me, src, 0, 0, ack, 2);
			udp_to(&p->daddr, pk, m);
		}
		handle(src, buf, n);
	}
}

// online rooms, every frame: report myself to the relay, punch towards players, notice dead links
static void p2p_update(double now) {
	if (!s_p2pOn || s_udp < 0 || !s_token || !s_haveSrv) return;
	bool due = s_udpOk ? now - s_lastUdpHello > 10 : (now - s_lastUdpHello > 0.5 && s_udpHelloTries < 20);
	if (due) {
		uint8_t pl[10]; memcpy(pl, &s_token, 4);
		u32 ip = (u32)gethostid(); memcpy(pl + 4, &ip, 4);
		struct sockaddr_in me; socklen_t ml = sizeof me; memset(&me, 0, sizeof me);
		getsockname(s_udp, (struct sockaddr *)&me, &ml);
		int port = ntohs(me.sin_port);
		pl[8] = port & 255; pl[9] = port >> 8;
		uint8_t pk[32]; int m = pk_build(pk, PK_UDPHELLO, s_me, 0, 0, 0, pl, 10);
		udp_to(&s_srvUdp, pk, m);
		s_lastUdpHello = now; s_udpHelloTries++;
	}
	for (int i = 1; i <= MAXP; i++) {
		Peer *p = &s_peers[i];
		if (!p->used || i == s_me) continue;
		if (p->direct && now - p->dseen > 5) direct_down(i);
		if (p->direct || !p->ncand) continue;
		if (now >= p->punchUntil) {
			if (!p->nextRetry) p->nextRetry = now + 30;                         // try again later
			else if (now >= p->nextRetry) { p->punchUntil = now + 4; p->nextRetry = 0; }
			continue;
		}
		if (now < p->nextPunch) continue;
		uint8_t pl[6]; memcpy(pl, &s_roomKey, 4); pl[4] = s_me; pl[5] = i;
		uint8_t pk[32]; int m = pk_build(pk, PK_PUNCH, s_me, i, 0, 0, pl, 6);
		for (int c = 0; c < p->ncand; c++) udp_to(&p->cand[c], pk, m);
		if (p->hasAddr && !same_addr(&p->daddr, &p->cand[0]) && (p->ncand < 2 || !same_addr(&p->daddr, &p->cand[1]))) udp_to(&p->daddr, pk, m);
		p->nextPunch = now + 0.2;
	}
}

static void recv_tcp(void) {
	if (s_tcp < 0) return;
	for (;;) {
		if (s_tcpLen >= (int)sizeof s_tcpBuf) s_tcpLen = 0;
		int r = recv(s_tcp, s_tcpBuf + s_tcpLen, sizeof s_tcpBuf - s_tcpLen, 0);
		if (r == 0) { close(s_tcp); s_tcp = -1; if (s_connected) { s_connected = false; for (int i = 1; i <= MAXP; i++) if (i != s_me) peer_gone(i); } return; }
		if (r < 0) break;
		s_tcpLen += r;
	}
	int o = 0;
	while (s_tcpLen - o >= 4) {
		int len = s_tcpBuf[o] | (s_tcpBuf[o + 1] << 8) | (s_tcpBuf[o + 2] << 16);
		if (s_tcpLen - o - 4 < len) break;
		handle(0, s_tcpBuf + o + 4, len);
		o += 4 + len;
	}
	memmove(s_tcpBuf, s_tcpBuf + o, s_tcpLen - o);
	s_tcpLen -= o;
}

// ---------------------------------------------------------------- per frame
static void send_shared(bool full) {
	int me = s_me;
	SharedTab *t = &s_shared[me];
	uint8_t buf[1400]; int o = 0;
	for (int i = 0; i < t->n; i++) {
		SharedVal *v = &t->v[i];
		if (!full && !v->dirty) continue;
		char nb[48];
		const char *val = v_cstrtmp(v->v, nb, 48);
		int nl = v->name->len > 255 ? 255 : v->name->len, vl = (int)strlen(val);
		if (vl > 1000) vl = 1000;
		if (o + 3 + nl + vl > (int)sizeof buf) break;
		buf[o++] = nl; memcpy(buf + o, v->name->s, nl); o += nl;
		buf[o++] = vl & 255; buf[o++] = vl >> 8; memcpy(buf + o, val, vl); o += vl;
		v->dirty = false;
	}
	if (!o) return;
	if (s_mode == NETMODE_ONLINE) {
		// straight to players with a direct link, through the relay to the rest
		uint16_t sq = ++s_shSeqOut; if (!sq) sq = ++s_shSeqOut;
		uint8_t pk[1480]; int n = pk_build(pk, PK_SHARED, me, 0, 0, sq, buf, o);
		uint32_t mask = 0;
		for (int i = 1; i <= MAXP; i++) {
			if (!s_peers[i].used || i == me) continue;
			if (is_direct(i)) udp_to(&s_peers[i].daddr, pk, n); else mask |= 1u << i;
		}
		relay_to(mask, PK_SHARED, 0, buf, o, sq, true);
		return;
	}
	if (!s_host) send_pk(1, PK_SHARED, me, 0, buf, o, false);
	else for (int i = 2; i <= MAXP; i++) if (s_peers[i].used) send_pk(i, PK_SHARED, me, 0, buf, o, false);
}

void net_update(void) {
	if (s_mode == NETMODE_WIFI || (s_mode == NETMODE_NONE && s_udp >= 0)) recv_wifi();
	else if (s_mode == NETMODE_NEARBY && (s_host || s_connected)) recv_uds();
	else if (s_mode == NETMODE_ONLINE) { recv_tcp(); recv_p2p(); }
	double now = vm_now();
	if (s_connected || s_host) {
		// online: resend unconfirmed direct messages; after 2 seconds the relay takes over
		if (s_mode == NETMODE_ONLINE) {
			p2p_update(now);
			for (int p = 1; p <= MAXP; p++) {
				if (!s_peers[p].used || p == s_me) continue;
				for (int i = 0; i < 24; i++) {
					if (!s_peers[p].pend[i].used || now < s_peers[p].pend[i].next) continue;
					if (++s_peers[p].pend[i].tries > 10 || !is_direct(p)) { direct_down(p); break; }
					udp_to(&s_peers[p].daddr, s_peers[p].pend[i].data, s_peers[p].pend[i].len);
					s_peers[p].pend[i].next = now + 0.2;
				}
			}
		}
		// resend unacknowledged packets (wifi)
		if (s_mode == NETMODE_WIFI) {
			for (int p = 1; p <= MAXP; p++) {
				if (!s_peers[p].used) continue;
				for (int i = 0; i < 24; i++) {
					if (!s_peers[p].pend[i].used || now < s_peers[p].pend[i].next) continue;
					if (++s_peers[p].pend[i].tries > 12) { s_peers[p].pend[i].used = false; continue; }
					raw_send(p, s_peers[p].pend[i].data, s_peers[p].pend[i].len);
					s_peers[p].pend[i].next = now + 0.25;
				}
			}
		}
		// keepalive + timeouts
		for (int p = 1; p <= MAXP; p++) {
			if (!s_peers[p].used || p == s_me) continue;
			// pings carry a time stamp; the answer gives the "ping to player" block
			if (now - s_peers[p].lastPing > 1.0) {
				uint32_t ms = now_ms();
				if (s_mode == NETMODE_ONLINE) {
					if (is_direct(p)) { uint8_t pk[32]; int m = pk_build(pk, PK_PING, s_me, p, 0, 0, &ms, 4); udp_to(&s_peers[p].daddr, pk, m); }
					else relay_to(1u << p, PK_PING, p, &ms, 4, 0, true);
				} else if (s_host || p == 1) send_pk(p, PK_PING, s_me, p, &ms, 4, false);
				s_peers[p].lastPing = now;
			}
			if (s_mode == NETMODE_WIFI && now - s_peers[p].lastSeen > 6.0) {
				if (s_host) peer_gone(p);
				else if (p == 1) { s_connected = false; for (int i = 1; i <= MAXP; i++) if (i != s_me) peer_gone(i); }
			}
		}
		// the online relay drops silent connections after 30 s
		static double s_lastRelayPing;
		if (s_mode == NETMODE_ONLINE && now - s_lastRelayPing > 5.0) { send_pk(0, PK_PING, s_me, 0, NULL, 0, false); s_lastRelayPing = now; }
		if (now - s_lastSharedSend > 0.05) {
			bool full = now - s_lastFullShared > 1.0;
			send_shared(full);
			if (full) s_lastFullShared = now;
			s_lastSharedSend = now;
		}
	}
	dispatch_events();
}

void net_on_stop(void) { /* rooms stay open across the green flag; leave with the block */ }

// ---------------------------------------------------------------- sockets
static int udp_open(int port) {
	if (!soc_up()) return -1;
	int s = socket(AF_INET, SOCK_DGRAM, 0);
	if (s < 0) return -1;
	int yes = 1;
	setsockopt(s, SOL_SOCKET, SO_BROADCAST, &yes, sizeof yes);
	struct sockaddr_in a; memset(&a, 0, sizeof a);
	a.sin_family = AF_INET; a.sin_port = htons(port); a.sin_addr.s_addr = INADDR_ANY;
	if (bind(s, (struct sockaddr *)&a, sizeof a) < 0) { close(s); return -1; }
	fcntl(s, F_SETFL, fcntl(s, F_GETFL, 0) | O_NONBLOCK);
	return s;
}

static void lan_query(void) {
	uint8_t q[8]; memcpy(q, "PBKQ", 4); memcpy(q + 4, &s_gameHash, 4);
	struct sockaddr_in a; memset(&a, 0, sizeof a);
	a.sin_family = AF_INET; a.sin_port = htons(LAN_PORT);
	a.sin_addr.s_addr = htonl(INADDR_BROADCAST);
	sendto(s_udp, q, 8, 0, (struct sockaddr *)&a, sizeof a);
	// also the subnet's own broadcast address (some routers drop 255.255.255.255)
	u32 ip = (u32)gethostid();
	a.sin_addr.s_addr = (ip & htonl(0xFFFFFF00)) | htonl(0xFF);
	sendto(s_udp, q, 8, 0, (struct sockaddr *)&a, sizeof a);
}

// online: "host:port"
typedef struct { char host[128]; int port; volatile int result; struct sockaddr_in addr; } TcpJob;
static TcpJob s_tcpJob;
static void tcp_connect_job(void *arg) {
	TcpJob *j = arg;
	j->result = -1;
	struct addrinfo hints, *res = NULL;
	memset(&hints, 0, sizeof hints);
	hints.ai_family = AF_INET; hints.ai_socktype = SOCK_STREAM;
	char port[16]; snprintf(port, sizeof port, "%d", j->port);
	if (getaddrinfo(j->host, port, &hints, &res) != 0 || !res) return;
	memcpy(&j->addr, res->ai_addr, sizeof j->addr);    // the relay listens for UDP on the same port
	int s = socket(AF_INET, SOCK_STREAM, 0);
	if (s < 0) { freeaddrinfo(res); return; }
	if (connect(s, res->ai_addr, res->ai_addrlen) < 0) { close(s); freeaddrinfo(res); return; }
	freeaddrinfo(res);
	fcntl(s, F_SETFL, fcntl(s, F_GETFL, 0) | O_NONBLOCK);
	j->result = s;
}
static bool online_target(void) {
	char addr[128];
	snprintf(addr, sizeof addr, "%s", s_server);
	if (!addr[0]) return false;
	char *c = strrchr(addr, ':');
	int port = ONLINE_PORT;
	if (c && !strchr(c, ']')) { *c = 0; port = atoi(c + 1); }
	snprintf(s_tcpJob.host, sizeof s_tcpJob.host, "%s", addr);
	s_tcpJob.port = port;
	return true;
}

// ---------------------------------------------------------------- uds jobs
typedef struct { uint8_t magic[4]; uint32_t hash; uint8_t players; char room[48]; } UdsAppData;
static volatile int s_udsResult;
static udsNetworkStruct s_udsNet;
static void uds_scan_job(void *arg) {
	(void)arg;
	s_udsResult = -1;
	size_t bufsz = 0x4000;
	u32 *tmp = malloc(bufsz);
	udsNetworkScanInfo *nets = NULL; size_t total = 0;
	if (R_SUCCEEDED(udsScanBeacons(tmp, bufsz, &nets, &total, UDS_COMMID, 0, NULL, false))) {
		s_nrooms = 0;
		for (size_t i = 0; i < total && s_nrooms < 31; i++) {
			UdsAppData ad; size_t got = 0;
			memset(&ad, 0, sizeof ad);
			if (R_FAILED(udsGetNetworkStructApplicationData(&nets[i].network, &ad, sizeof ad, &got))) continue;
			if (memcmp(ad.magic, "PBK3", 4) || ad.hash != s_gameHash) continue;
			ad.room[47] = 0;
			snprintf(s_rooms[s_nrooms].name, 64, "%s", ad.room);
			s_rooms[s_nrooms].uds = nets[i].network;
			s_rooms[s_nrooms].players = nets[i].network.total_nodes;
			s_nrooms++;
		}
		s_udsResult = 1;
	}
	free(nets);
	free(tmp);
}
static void uds_host_job(void *arg) {
	(void)arg;
	s_udsResult = -1;
	udsGenerateDefaultNetworkStruct(&s_udsNet, UDS_COMMID, 0, 8);
	if (R_FAILED(udsCreateNetwork(&s_udsNet, "PocketBlocks", 12, &s_bind, UDS_CHANNEL, UDS_DEFAULT_RECVBUFSIZE))) return;
	UdsAppData ad; memset(&ad, 0, sizeof ad);
	memcpy(ad.magic, "PBK3", 4); ad.hash = s_gameHash; ad.players = 1;
	snprintf(ad.room, sizeof ad.room, "%s", s_room);
	udsSetApplicationData(&ad, sizeof ad);
	s_udsResult = 1;
}
static void uds_join_job(void *arg) {
	(void)arg;
	s_udsResult = -1;
	for (int tries = 0; tries < 3; tries++) {
		if (R_SUCCEEDED(udsConnectNetwork(&s_udsNet, "PocketBlocks", 12, &s_bind, UDS_BROADCAST_NETWORKNODEID, UDSCONTYPE_Client, UDS_CHANNEL, UDS_DEFAULT_RECVBUFSIZE))) {
			s_udsResult = 1; return;
		}
		svcSleepThread(300000000ULL);
	}
}
static bool uds_up(void) {
	if (s_udsInit) return true;
	s_udsInit = R_SUCCEEDED(udsInit(0x3000, NULL));
	return s_udsInit;
}

// ---------------------------------------------------------------- room blocks
void net_set_server(const char *a) { snprintf(s_server, sizeof s_server, "%s", a); }

static void reset_room(void) {
	for (int i = 0; i <= MAXP; i++) { if (i) memset(&s_peers[i], 0, sizeof(Peer)); shared_clear(i); }
	s_connected = false; s_host = false; s_me = 0;
}

void net_leave(void) {
	if (s_mode == NETMODE_NONE && s_udp < 0) return;
	if (s_connected || s_host) {
		if (s_mode == NETMODE_ONLINE) send_pk(0, PK_BYE, s_me, 0, NULL, 0, false);
		else for (int i = 1; i <= MAXP; i++) if (s_peers[i].used && i != s_me) send_pk(i, PK_BYE, s_me, i, NULL, 0, false);
	}
	if (s_mode == NETMODE_NEARBY) {
		if (s_host) udsDestroyNetwork(); else udsDisconnectNetwork();
		udsUnbind(&s_bind);
	}
	if (s_udp >= 0) { close(s_udp); s_udp = -1; }
	if (s_tcp >= 0) { close(s_tcp); s_tcp = -1; }
	s_tcpLen = 0;
	s_token = 0; s_roomKey = 0; s_udpOk = false; s_haveSrv = false; s_udpHelloTries = 0;
	reset_room();
	s_mode = NETMODE_NONE;
	s_udsLastMask = 0;
}

// Scratch block "host room [] using []": waits until the room is open.
int net_do_host(Thr *th, const char *room, int mode) {
	BlockState *bs = &th->bs;
	if (!bs->active) {
		net_leave();
		bs->active = 1; bs->t0 = vm_now();
		snprintf(s_room, sizeof s_room, "%s", room && *room ? room : "Room");
		s_mode = mode;
		bs->i = 0;
	}
	double el = vm_now() - bs->t0;
	if (mode == NETMODE_WIFI) {
		s_udp = udp_open(LAN_PORT);
		if (s_udp < 0) { s_mode = NETMODE_NONE; return NR_DONE; }
		s_host = true; s_me = 1; s_connected = true;
		s_peers[1].used = true; snprintf(s_peers[1].name, 32, "%s", n3ds_username());
		return NR_DONE;
	}
	if (mode == NETMODE_NEARBY) {
		if (bs->i == 0) { if (!uds_up() || !job_start(uds_host_job, NULL)) { s_mode = NETMODE_NONE; return NR_DONE; } bs->i = 1; return NR_RETRY; }
		if (s_jobBusy && el < 10) return NR_RETRY;
		if (s_udsResult > 0) {
			s_host = true; s_me = 1; s_connected = true; s_udsLastMask = 1;
			s_peers[1].used = true; snprintf(s_peers[1].name, 32, "%s", n3ds_username());
		} else s_mode = NETMODE_NONE;
		return NR_DONE;
	}
	// online: connect, then CREATE
	s_p2pOn = !(P.flags & PF_NO_P2P);
	if (bs->i == 0) {
		if (!soc_up() || !online_target() || !job_start(tcp_connect_job, &s_tcpJob)) { s_mode = NETMODE_NONE; return NR_DONE; }
		bs->i = 1; return NR_RETRY;
	}
	if (bs->i == 1) {
		if (s_jobBusy && el < 12) return NR_RETRY;
		if (s_tcpJob.result < 0) { s_mode = NETMODE_NONE; return NR_DONE; }
		s_tcp = s_tcpJob.result; s_srvUdp = s_tcpJob.addr; s_haveSrv = true;
		uint8_t pl[200]; int o = 0;
		uint32_t h = s_gameHash; memcpy(pl, &h, 4); o = 4;
		const char *nm = n3ds_username(); int nl = (int)strlen(nm); pl[o++] = nl; memcpy(pl + o, nm, nl); o += nl;
		int rl = (int)strlen(s_room); memcpy(pl + o, s_room, rl); o += rl;
		send_pk(0, PK_CREATE, 0, 0, pl, o, false);
		bs->i = 2; return NR_RETRY;
	}
	recv_tcp();
	if (s_connected) return NR_DONE;
	if (s_tcp < 0 || el > 12) { net_leave(); return NR_DONE; }
	return NR_RETRY;
}

int net_do_find(Thr *th, int mode) {
	BlockState *bs = &th->bs;
	if (!bs->active) {
		bs->active = 1; bs->t0 = vm_now(); bs->i = 0;
		s_nrooms = 0; s_rooms[31].players = 0;
	}
	double el = vm_now() - bs->t0;
	if (mode == NETMODE_WIFI) {
		if (bs->i == 0) {
			if (s_udp < 0 && s_mode == NETMODE_NONE) s_udp = udp_open(0);
			if (s_udp < 0) return NR_DONE;
			lan_query(); bs->i = 1;
		}
		recv_wifi();
		if (el > 0.5 && bs->i == 1) { lan_query(); bs->i = 2; }
		return el < 1.2 ? NR_RETRY : NR_DONE;
	}
	if (mode == NETMODE_NEARBY) {
		if (bs->i == 0) { if (!uds_up() || !job_start(uds_scan_job, NULL)) return NR_DONE; bs->i = 1; return NR_RETRY; }
		return (s_jobBusy && el < 10) ? NR_RETRY : NR_DONE;
	}
	// online: connect (if needed) and LIST
	if (bs->i == 0) {
		if (s_tcp >= 0) { bs->i = 2; }
		else {
			if (!soc_up() || !online_target() || !job_start(tcp_connect_job, &s_tcpJob)) return NR_DONE;
			bs->i = 1; return NR_RETRY;
		}
	}
	if (bs->i == 1) {
		if (s_jobBusy && el < 12) return NR_RETRY;
		if (s_tcpJob.result < 0) return NR_DONE;
		s_tcp = s_tcpJob.result; s_mode = NETMODE_ONLINE; s_srvUdp = s_tcpJob.addr; s_haveSrv = true;
		bs->i = 2;
	}
	if (bs->i == 2) {
		uint32_t h = s_gameHash;
		send_pk(0, PK_LIST, 0, 0, &h, 4, false);
		bs->i = 3;
	}
	recv_tcp();
	if (s_rooms[31].players == -1) { s_rooms[31].players = 0; return NR_DONE; }
	return (s_tcp >= 0 && el < 8) ? NR_RETRY : NR_DONE;
}

int net_do_join(Thr *th, const char *room, int mode) {
	BlockState *bs = &th->bs;
	if (!bs->active) {
		bs->active = 1; bs->t0 = vm_now(); bs->i = 0;
		if (s_connected || s_host) net_leave();
		snprintf(s_room, sizeof s_room, "%s", room);
	}
	double el = vm_now() - bs->t0;
	if (mode == NETMODE_WIFI) {
		if (bs->i == 0) {
			s_mode = NETMODE_NONE;
			if (s_udp < 0) s_udp = udp_open(0);
			if (s_udp < 0) return NR_DONE;
			s_nrooms = 0; lan_query(); bs->i = 1; bs->a = vm_now();
		}
		if (bs->i == 1) {
			recv_wifi();
			int found = -1;
			for (int i = 0; i < s_nrooms; i++) if (!strcasecmp(s_rooms[i].name, s_room)) found = i;
			if (found < 0) {
				if (vm_now() - bs->a > 0.6) { lan_query(); bs->a = vm_now(); }
				return el < 3 ? NR_RETRY : NR_DONE;
			}
			s_mode = NETMODE_WIFI;
			memset(&s_peers[1], 0, sizeof(Peer));
			s_peers[1].used = true; s_peers[1].addr = s_rooms[found].addr; s_peers[1].lastSeen = vm_now();
			snprintf(s_peers[1].name, 32, "Host");
			const char *nm = n3ds_username();
			send_pk(1, PK_HELLO, 0, 1, nm, (int)strlen(nm), true);
			bs->i = 2;
		}
		recv_wifi();
		if (s_connected) return NR_DONE;
		if (el > 6) { net_leave(); return NR_DONE; }
		// resends happen in net_update
		return NR_RETRY;
	}
	if (mode == NETMODE_NEARBY) {
		if (bs->i == 0) {
			if (!uds_up() || !job_start(uds_scan_job, NULL)) return NR_DONE;
			bs->i = 1; return NR_RETRY;
		}
		if (bs->i == 1) {
			if (s_jobBusy && el < 10) return NR_RETRY;
			int found = -1;
			for (int i = 0; i < s_nrooms; i++) if (!strcasecmp(s_rooms[i].name, s_room)) found = i;
			if (found < 0) return NR_DONE;
			s_udsNet = s_rooms[found].uds;
			if (!job_start(uds_join_job, NULL)) return NR_DONE;
			bs->i = 2; return NR_RETRY;
		}
		if (bs->i == 2) {
			if (s_jobBusy && el < 15) return NR_RETRY;
			if (s_udsResult < 0) return NR_DONE;
			s_mode = NETMODE_NEARBY;
			udsConnectionStatus st;
			if (R_SUCCEEDED(udsGetConnectionStatus(&st))) s_me = st.cur_NetworkNodeID;
			s_peers[1].used = true; snprintf(s_peers[1].name, 32, "Host");
			bs->i = 3;
		}
		recv_uds();
		if (s_connected) return NR_DONE;
		if (el > 15) { net_leave(); return NR_DONE; }
		return NR_RETRY;
	}
	// online
	s_p2pOn = !(P.flags & PF_NO_P2P);
	if (bs->i == 0) {
		if (s_tcp >= 0) bs->i = 2;
		else {
			if (!soc_up() || !online_target() || !job_start(tcp_connect_job, &s_tcpJob)) return NR_DONE;
			bs->i = 1; return NR_RETRY;
		}
	}
	if (bs->i == 1) {
		if (s_jobBusy && el < 12) return NR_RETRY;
		if (s_tcpJob.result < 0) return NR_DONE;
		s_tcp = s_tcpJob.result; s_srvUdp = s_tcpJob.addr; s_haveSrv = true;
		bs->i = 2;
	}
	if (bs->i == 2) {
		s_mode = NETMODE_ONLINE;
		uint8_t pl[200]; int o = 0;
		uint32_t h = s_gameHash; memcpy(pl, &h, 4); o = 4;
		const char *nm = n3ds_username(); int nl = (int)strlen(nm); pl[o++] = nl; memcpy(pl + o, nm, nl); o += nl;
		int rl = (int)strlen(s_room); memcpy(pl + o, s_room, rl); o += rl;
		send_pk(0, PK_JOINROOM, 0, 0, pl, o, false);
		bs->i = 3;
	}
	recv_tcp();
	if (s_connected) return NR_DONE;
	if (s_tcp < 0 || el > 12) { net_leave(); return NR_DONE; }
	return NR_RETRY;
}

void net_send(const char *msg, int to) {
	if (!s_connected) return;
	int len = (int)strlen(msg);
	if (s_mode == NETMODE_ONLINE) {
		// straight to players with a direct link (confirmed, see net_update), through the relay to the rest;
		// the message number lets players drop a copy that arrives both ways
		uint16_t id = ++s_msgId; if (!id) id = ++s_msgId;
		uint32_t mask = 0;
		for (int i = 1; i <= MAXP; i++) {
			if (!s_peers[i].used || i == s_me || (to != 0 && to != i)) continue;
			if (!is_direct(i) || !direct_reliable(i, PK_MSG, to, msg, len, id)) mask |= 1u << i;
		}
		relay_to(mask, PK_MSG, to, msg, len, id, false);
		return;
	}
	if (s_host) {
		for (int i = 2; i <= MAXP; i++) if (s_peers[i].used && (to == 0 || to == i)) send_pk(i, PK_MSG, 1, to, msg, len, true);
		if (to == 1) push_event(NETEV_MSG, 1, msg, len);
	} else {
		send_pk(1, PK_MSG, s_me, to, msg, len, true);
		if (to == s_me) push_event(NETEV_MSG, s_me, msg, len);
	}
}

bool net_connected(void) { return s_connected; }
// "connection to player": direct / relay (online), local (same Wi-Fi, nearby), me, or empty
const char *net_link(int n) {
	if (!s_connected || n < 1 || n > MAXP || !s_peers[n].used) return "";
	if (n == s_me) return "me";
	if (s_mode != NETMODE_ONLINE) return "local";
	return is_direct(n) ? "direct" : "relay";
}
// "ping to player": round trip in milliseconds, 0 when not known
int net_ping(int n) {
	if (!s_connected || n < 1 || n > MAXP || !s_peers[n].used || n == s_me) return 0;
	int ms = (int)(s_peers[n].rtt + 0.5);
	return s_peers[n].rtt > 0 && ms < 1 ? 1 : ms;   // 0 means not measured yet
}
int net_my_number(void) { return s_connected ? s_me : 0; }
int net_player_count(void) { return s_connected ? player_count_raw() : 0; }
const char *net_player_name(int n) {
	if (!s_connected || n < 1 || n > MAXP || !s_peers[n].used) return "";
	if (n == s_me) return n3ds_username();
	return s_peers[n].name;
}
int net_room_count(void) { return s_nrooms; }
const char *net_room_name(int i) { return (i >= 1 && i <= s_nrooms) ? s_rooms[i - 1].name : ""; }
Str *net_rooms_text(void) {
	char buf[2200]; int o = 0; buf[0] = 0;
	for (int i = 0; i < s_nrooms; i++) o += snprintf(buf + o, sizeof buf - o, "%s%s", i ? ", " : "", s_rooms[i].name);
	return str_cstr(buf);
}

// ---------------------------------------------------------------- http
typedef struct {
	char *url, *body;
	char *out; size_t len, cap;
	long status;
	volatile bool done;
} HttpJob;
static HttpJob s_http;
static size_t http_write(char *p, size_t sz, size_t n, void *ud) {
	HttpJob *j = ud;
	size_t add = sz * n;
	if (j->len + add > 2 * 1024 * 1024) return 0;
	if (j->len + add + 1 > j->cap) { j->cap = (j->len + add + 1) * 2; j->out = realloc(j->out, j->cap); }
	memcpy(j->out + j->len, p, add); j->len += add; j->out[j->len] = 0;
	return add;
}
static void http_job(void *arg) {
	HttpJob *j = arg;
	CURL *c = curl_easy_init();
	j->status = 0;
	if (c) {
		curl_easy_setopt(c, CURLOPT_URL, j->url);
		curl_easy_setopt(c, CURLOPT_FOLLOWLOCATION, 1L);
		curl_easy_setopt(c, CURLOPT_USERAGENT, "PocketBlocks/1.0 (Nintendo 3DS)");
		curl_easy_setopt(c, CURLOPT_TIMEOUT, 20L);
		curl_easy_setopt(c, CURLOPT_CONNECTTIMEOUT, 10L);
		curl_easy_setopt(c, CURLOPT_CAINFO, "romfs:/cacert.pem");
		curl_easy_setopt(c, CURLOPT_WRITEFUNCTION, http_write);
		curl_easy_setopt(c, CURLOPT_WRITEDATA, j);
		curl_easy_setopt(c, CURLOPT_ACCEPT_ENCODING, "");
		struct curl_slist *hdrs = NULL;
		if (j->body) {
			const char *b = j->body;
			while (*b == ' ' || *b == '\n') b++;
			hdrs = curl_slist_append(hdrs, (*b == '{' || *b == '[') ? "Content-Type: application/json" : "Content-Type: text/plain; charset=utf-8");
			curl_easy_setopt(c, CURLOPT_HTTPHEADER, hdrs);
			curl_easy_setopt(c, CURLOPT_POSTFIELDS, j->body);
		}
		if (curl_easy_perform(c) == CURLE_OK) curl_easy_getinfo(c, CURLINFO_RESPONSE_CODE, &j->status);
		curl_slist_free_all(hdrs);
		curl_easy_cleanup(c);
	}
	j->done = true;
}

int net_do_fetch(Thr *th, const char *url, const char *body, Value *out) {
	BlockState *bs = &th->bs;
	if (!bs->active) {
		if (!soc_up()) { s_httpStatus = 0; *out = V_EMPTY; return NR_DONE; }
		if (s_jobBusy) return NR_RETRY;   // another request is going; wait our turn
		bs->active = 1;
		memset(&s_http, 0, sizeof s_http);
		// a bare address gets https://
		if (!strstr(url, "://")) { s_http.url = malloc(strlen(url) + 9); sprintf(s_http.url, "https://%s", url); }
		else s_http.url = strdup(url);
		s_http.body = body ? strdup(body) : NULL;
		job_start(http_job, &s_http);
		bs->p = &s_http;
		return NR_RETRY;
	}
	if (!s_http.done) return NR_RETRY;
	s_httpStatus = (int)s_http.status;
	*out = s_http.out ? v_str(str_new(s_http.out, (int)s_http.len)) : V_EMPTY;
	free(s_http.out); free(s_http.url); free(s_http.body);
	memset(&s_http, 0, sizeof s_http);
	return NR_DONE;
}
int net_status_code(void) { return s_httpStatus; }

// ---------------------------------------------------------------- json
static const char *js_ws(const char *p) { while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r') p++; return p; }
static const char *js_skip(const char *p);
static const char *js_skip_str(const char *p) {
	p++;
	while (*p && *p != '"') { if (*p == '\\' && p[1]) p++; p++; }
	return *p ? p + 1 : p;
}
static const char *js_skip(const char *p) {
	p = js_ws(p);
	if (*p == '"') return js_skip_str(p);
	if (*p == '{' || *p == '[') {
		char open = *p, close = open == '{' ? '}' : ']';
		int depth = 0;
		while (*p) {
			if (*p == '"') { p = js_skip_str(p); continue; }
			if (*p == open) depth++;
			else if (*p == close) { depth--; if (!depth) return p + 1; }
			p++;
		}
		return p;
	}
	while (*p && *p != ',' && *p != '}' && *p != ']' && *p != ' ' && *p != '\n' && *p != '\r' && *p != '\t') p++;
	return p;
}
static Str *js_decode_str(const char *p) {
	const char *e = js_skip_str(p);
	int cap = (int)(e - p) + 4;
	char *o = malloc(cap), *w = o;
	p++;
	while (*p && *p != '"') {
		if (*p == '\\') {
			p++;
			switch (*p) {
			case 'n': *w++ = '\n'; break; case 't': *w++ = '\t'; break; case 'r': *w++ = '\r'; break;
			case 'b': *w++ = '\b'; break; case 'f': *w++ = '\f'; break;
			case 'u': {
				unsigned cp = 0;
				for (int i = 1; i <= 4 && p[i]; i++) { char c = p[i]; cp = cp * 16 + (c <= '9' ? c - '0' : (c | 32) - 'a' + 10); }
				p += 4;
				if (cp >= 0xD800 && cp < 0xDC00 && p[1] == '\\' && p[2] == 'u') {
					unsigned lo = 0;
					for (int i = 3; i <= 6 && p[i]; i++) { char c = p[i]; lo = lo * 16 + (c <= '9' ? c - '0' : (c | 32) - 'a' + 10); }
					cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00); p += 6;
				}
				if (cp < 0x80) *w++ = cp;
				else if (cp < 0x800) { *w++ = 0xC0 | (cp >> 6); *w++ = 0x80 | (cp & 63); }
				else if (cp < 0x10000) { *w++ = 0xE0 | (cp >> 12); *w++ = 0x80 | ((cp >> 6) & 63); *w++ = 0x80 | (cp & 63); }
				else { *w++ = 0xF0 | (cp >> 18); *w++ = 0x80 | ((cp >> 12) & 63); *w++ = 0x80 | ((cp >> 6) & 63); *w++ = 0x80 | (cp & 63); }
				break;
			}
			default: *w++ = *p; break;
			}
			p++;
		} else *w++ = *p++;
	}
	*w = 0;
	Str *s = str_cstr(o);
	free(o);
	return s;
}

// path: keys and indexes separated by '.' or '/', or written as [0] / ["key"]; indexes start at 0 like JSON
Str *net_json_get(const char *json, const char *path) {
	const char *p = js_ws(json);
	char seg[256];
	const char *q = path;
	while (*q) {
		while (*q == '.' || *q == '/' || *q == ' ') q++;
		if (!*q) break;
		int n = 0;
		if (*q == '[') {
			q++;
			if (*q == '"' || *q == '\'') { char qc = *q++; while (*q && *q != qc && n < 255) seg[n++] = *q++; if (*q) q++; }
			else while (*q && *q != ']' && n < 255) seg[n++] = *q++;
			if (*q == ']') q++;
		} else while (*q && *q != '.' && *q != '/' && *q != '[' && n < 255) seg[n++] = *q++;
		seg[n] = 0;
		if (*p == '{') {
			p = js_ws(p + 1);
			bool found = false;
			while (*p && *p != '}') {
				if (*p != '"') return str_cstr("");
				Str *k = js_decode_str(p);
				p = js_ws(js_skip_str(p));
				if (*p == ':') p = js_ws(p + 1);
				if (!strcmp(k->s, seg)) { str_unref(k); found = true; break; }
				str_unref(k);
				p = js_ws(js_skip(p));
				if (*p == ',') p = js_ws(p + 1);
			}
			if (!found) return str_cstr("");
		} else if (*p == '[') {
			char *end; long idx = strtol(seg, &end, 10);
			if (end == seg) return str_cstr("");
			p = js_ws(p + 1);
			for (long i = 0; i < idx && *p && *p != ']'; i++) { p = js_ws(js_skip(p)); if (*p == ',') p = js_ws(p + 1); }
			if (!*p || *p == ']') return str_cstr("");
		} else return str_cstr("");
	}
	p = js_ws(p);
	if (*p == '"') return js_decode_str(p);
	const char *e = js_skip(p);
	if (e - p == 4 && !strncmp(p, "null", 4)) return str_cstr("");
	return str_new(p, (int)(e - p));
}
