// Networking: web requests and rooms (nearby local wireless, same Wi-Fi, online through a relay server).
#pragma once
#include "vm.h"

enum { NETMODE_NONE, NETMODE_NEARBY, NETMODE_WIFI, NETMODE_ONLINE };
enum { NETEV_MSG, NETEV_JOIN, NETEV_LEAVE };

void net_init(void);
void net_exit(void);
void net_update(void);                 // every frame: receive, keepalive, shared values, start hats
void net_on_stop(void);
bool net_thread_continue(Thr *th);  // a network-hat thread finished: run it again with the next event?
int net_mode_from(const char *s);

// blocks (return NR_DONE / NR_RETRY)
int net_do_fetch(Thr *th, const char *url, const char *body, Value *out);
int net_do_host(Thr *th, const char *room, int mode);
int net_do_find(Thr *th, int mode);
int net_do_join(Thr *th, const char *room, int mode);
void net_leave(void);
void net_send(const char *msg, int to);
void net_set_shared(const char *name, Value v);
Value net_get_shared(const char *name, int player);   // new reference
bool net_connected(void);
const char *net_link(int n);           // direct / relay / local / me / ""
int net_ping(int n);                   // ms, 0 = not known
int net_my_number(void);
int net_player_count(void);
const char *net_player_name(int n);
int net_status_code(void);
int net_room_count(void);
const char *net_room_name(int i);      // 1-based
Str *net_rooms_text(void);
Str *net_json_get(const char *json, const char *path);
void net_set_server(const char *addr);
Value net_last_message(void);
int net_last_sender(void);
