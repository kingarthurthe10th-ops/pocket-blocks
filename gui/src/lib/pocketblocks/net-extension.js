// The "Network" block category: web requests, and rooms where 3DSes (and PCs testing in the editor) send each other data.
// Opcodes and argument names must match app/compiler/ops.js. On the PC the work is done by the desktop app
// (window.PocketBlocksHost.net), which speaks the same protocol as the 3DS.
import {pcState, gameTitle} from './state';

const title = () => (pcState.vm ? gameTitle(pcState.vm, pcState.projectTitle) : 'My 3DS game');

const BlockType = {COMMAND: 'command', REPORTER: 'reporter', BOOLEAN: 'Boolean', HAT: 'hat'};
const ArgumentType = {NUMBER: 'number', STRING: 'string'};
const COLOR = '#0fa3b1';

const iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40">
<circle cx="20" cy="20" r="19" fill="${COLOR}" stroke="#0a7680" stroke-width="1.5"/>
<circle cx="20" cy="20" r="13" fill="none" stroke="#fff" stroke-width="2.5"/>
<ellipse cx="20" cy="20" rx="5.5" ry="13" fill="none" stroke="#fff" stroke-width="2.2"/>
<path d="M8 15.5h24M8 24.5h24" stroke="#fff" stroke-width="2.2"/></svg>`;
const iconURI = `data:image/svg+xml;base64,${btoa(iconSvg)}`;

const host = () => (typeof window !== 'undefined' && window.PocketBlocksHost && window.PocketBlocksHost.net) || null;

const jsonGet = (text, path) => {
    let v;
    try {
        v = JSON.parse(text);
    } catch (e) {
        return '';
    }
    const parts = [];
    String(path).replace(/\[(\d+)\]|([^.[\]]+)/g, (m, idx, key) => {
        parts.push(idx === undefined ? key : Number(idx));
        return m;
    });
    for (const p of parts) {
        if (v === null || typeof v !== 'object') return '';
        v = v[p];
    }
    if (v === null || v === undefined) return '';
    if (typeof v === 'object') return JSON.stringify(v);
    return v;
};

class PocketNetBlocks {
    constructor (runtime) {
        this.runtime = runtime;
        this._status = 0;
        this._connected = false;
        this.me = 0;
        this.players = new Map();
        this.rooms = [];
        this.shared = new Map();       // player -> Map(name -> value)
        this.lastMessage = '';
        this.lastSender = 0;
        this.links = new Map();       // player -> {kind: 'direct' | 'relay' | 'local', ping}
        const h = host();
        if (h) {
            h.onState(s => {
                this._connected = s.connected;
                this.me = s.me;
                this.players = new Map(s.players);
                this.links = new Map(s.links || []);
                if (!s.connected) this.shared = new Map();
            });
            h.onEvent(e => this._event(e));
            h.onShared(({from, name, value}) => {
                if (!this.shared.has(from)) this.shared.set(from, new Map());
                this.shared.get(from).set(name, value);
            });
        }
        runtime.on('PROJECT_STOP_ALL', () => {
            // leaving the room when the game is stopped mirrors quitting the game on a 3DS
            if (this._connected && host()) host().leave();
        });
    }

    _event (e) {
        if (e.kind === 'msg') {
            this.lastMessage = e.text;
            this.lastSender = e.from;
        }
        if (e.kind === 'leave' && this.shared.has(e.from)) this.shared.delete(e.from);
        const hat = e.kind === 'msg' ? 'net_whenMessage' : e.kind === 'join' ? 'net_whenJoin' : 'net_whenLeave';
        const threads = this.runtime.startHats(hat) || [];
        for (const t of threads) {
            t.pbNet = {msg: e.text, from: e.from};
        }
    }

    getInfo () {
        return {
            id: 'net',
            name: 'Network',
            color1: COLOR,
            color2: '#0d8f9b',
            color3: '#0a7680',
            menuIconURI: iconURI,
            blockIconURI: iconURI,
            blocks: [
                {opcode: 'fetch', blockType: BlockType.REPORTER, text: 'get [URL]',
                    arguments: {URL: {type: ArgumentType.STRING, defaultValue: 'https://example.com/'}}},
                {opcode: 'post', blockType: BlockType.REPORTER, text: 'post [DATA] to [URL]',
                    arguments: {DATA: {type: ArgumentType.STRING, defaultValue: 'hello'}, URL: {type: ArgumentType.STRING, defaultValue: 'https://example.com/'}}},
                {opcode: 'json', blockType: BlockType.REPORTER, text: 'item [PATH] of JSON [JSON]',
                    arguments: {PATH: {type: ArgumentType.STRING, defaultValue: 'name'}, JSON: {type: ArgumentType.STRING, defaultValue: '{"name": "3DS"}'}}},
                {opcode: 'status', blockType: BlockType.REPORTER, text: 'last status code'},
                '---',
                {opcode: 'host', blockType: BlockType.COMMAND, text: 'host room [ROOM] on [MODE]',
                    arguments: {ROOM: {type: ArgumentType.STRING, defaultValue: 'my room'}, MODE: {type: ArgumentType.STRING, menu: 'modes', defaultValue: 'nearby'}}},
                {opcode: 'find', blockType: BlockType.COMMAND, text: 'find rooms on [MODE]',
                    arguments: {MODE: {type: ArgumentType.STRING, menu: 'modes', defaultValue: 'nearby'}}},
                {opcode: 'roomCount', blockType: BlockType.REPORTER, text: 'number of rooms found'},
                {opcode: 'roomName', blockType: BlockType.REPORTER, text: 'name of room [N]',
                    arguments: {N: {type: ArgumentType.NUMBER, defaultValue: 1}}},
                {opcode: 'roomsFound', blockType: BlockType.REPORTER, text: 'rooms found'},
                {opcode: 'join', blockType: BlockType.COMMAND, text: 'join room [ROOM] on [MODE]',
                    arguments: {ROOM: {type: ArgumentType.STRING, defaultValue: 'my room'}, MODE: {type: ArgumentType.STRING, menu: 'modes', defaultValue: 'nearby'}}},
                {opcode: 'leave', blockType: BlockType.COMMAND, text: 'leave room'},
                {opcode: 'connected', blockType: BlockType.BOOLEAN, text: 'in a room?'},
                '---',
                {opcode: 'myNumber', blockType: BlockType.REPORTER, text: 'my player number'},
                {opcode: 'playerCount', blockType: BlockType.REPORTER, text: 'number of players'},
                {opcode: 'playerName', blockType: BlockType.REPORTER, text: 'name of player [N]',
                    arguments: {N: {type: ArgumentType.NUMBER, defaultValue: 1}}},
                {opcode: 'whenJoin', blockType: BlockType.HAT, isEdgeActivated: false, text: 'when a player joins'},
                {opcode: 'whenLeave', blockType: BlockType.HAT, isEdgeActivated: false, text: 'when a player leaves'},
                {opcode: 'lastPlayer', blockType: BlockType.REPORTER, text: 'that player'},
                '---',
                {opcode: 'send', blockType: BlockType.COMMAND, text: 'send [MSG] to [TO]',
                    arguments: {MSG: {type: ArgumentType.STRING, defaultValue: 'hello!'}, TO: {type: ArgumentType.STRING, menu: 'to', defaultValue: 'everyone'}}},
                {opcode: 'whenMessage', blockType: BlockType.HAT, isEdgeActivated: false, text: 'when I receive a message'},
                {opcode: 'message', blockType: BlockType.REPORTER, text: 'message'},
                {opcode: 'sender', blockType: BlockType.REPORTER, text: 'sender'},
                '---',
                {opcode: 'setShared', blockType: BlockType.COMMAND, text: 'set my shared [NAME] to [VALUE]',
                    arguments: {NAME: {type: ArgumentType.STRING, defaultValue: 'x'}, VALUE: {type: ArgumentType.STRING, defaultValue: '0'}}},
                {opcode: 'shared', blockType: BlockType.REPORTER, text: 'shared [NAME] of player [N]',
                    arguments: {NAME: {type: ArgumentType.STRING, defaultValue: 'x'}, N: {type: ArgumentType.NUMBER, defaultValue: 1}}},
                '---',
                {opcode: 'link', blockType: BlockType.REPORTER, text: 'connection to player [N]',
                    arguments: {N: {type: ArgumentType.NUMBER, defaultValue: 2}}},
                {opcode: 'ping', blockType: BlockType.REPORTER, text: 'ping to player [N]',
                    arguments: {N: {type: ArgumentType.NUMBER, defaultValue: 2}}},
                {opcode: 'setServer', blockType: BlockType.COMMAND, text: 'use online server [ADDR]',
                    arguments: {ADDR: {type: ArgumentType.STRING, defaultValue: 'example.com:47820'}}}
            ],
            menus: {
                modes: {acceptReporters: false, items: [
                    {text: 'nearby (local play)', value: 'nearby'},
                    {text: 'same Wi-Fi', value: 'wifi'},
                    {text: 'online', value: 'online'}
                ]},
                to: {acceptReporters: true, items: ['everyone', '1', '2', '3', '4']}
            }
        };
    }

    _p2p () {
        return !(pcState.settings && pcState.settings.p2p === false);
    }
    _settingsServer () {
        return (pcState.settings && pcState.settings.server) || '';
    }

    fetch (args) {
        return this._request(String(args.URL), null);
    }
    post (args) {
        return this._request(String(args.URL), String(args.DATA));
    }
    _request (url, body) {
        const h = host();
        const p = h ? h.fetch(url, body) :
            window.fetch(url, body === null ? {} : {method: 'POST', body}).then(r => r.text().then(text => ({status: r.status, text})));
        return p.then(r => {
            this._status = r.status;
            return r.text;
        }, () => {
            this._status = 0;
            return '';
        });
    }
    json (args) {
        return jsonGet(args.JSON, args.PATH);
    }
    status () {
        return this._status;
    }

    host (args) {
        const h = host();
        if (!h) return;
        return h.host(title(), String(args.ROOM), String(args.MODE), this._settingsServer(), this._p2p()).then(() => {});
    }
    find (args) {
        const h = host();
        if (!h) return;
        return h.find(title(), String(args.MODE), this._settingsServer()).then(rooms => {
            this.rooms = rooms || [];
        });
    }
    roomCount () {
        return this.rooms.length;
    }
    roomName (args) {
        return this.rooms[Math.floor(Number(args.N)) - 1] || '';
    }
    roomsFound () {
        return this.rooms.join(' ');
    }
    join (args) {
        const h = host();
        if (!h) return;
        return h.join(title(), String(args.ROOM), String(args.MODE), this._settingsServer(), this._p2p()).then(() => {});
    }
    leave () {
        const h = host();
        if (h) h.leave();
    }
    connected () {
        return this._connected;
    }
    myNumber () {
        return this._connected ? this.me : 0;
    }
    playerCount () {
        return this._connected ? this.players.size : 0;
    }
    playerName (args) {
        return this.players.get(Math.floor(Number(args.N))) || '';
    }
    whenJoin () {
        return false;
    }
    whenLeave () {
        return false;
    }
    lastPlayer (args, util) {
        return (util.thread.pbNet && util.thread.pbNet.from) || 0;
    }
    send (args) {
        const h = host();
        if (!h || !this._connected) return;
        const to = String(args.TO).toLowerCase();
        h.send(String(args.MSG), to === 'everyone' || to === 'all' ? 0 : (Math.floor(Number(args.TO)) || 0));
    }
    whenMessage () {
        return false;
    }
    message (args, util) {
        return util.thread.pbNet ? util.thread.pbNet.msg : this.lastMessage;
    }
    sender (args, util) {
        return util.thread.pbNet ? util.thread.pbNet.from : this.lastSender;
    }
    setShared (args) {
        const name = String(args.NAME);
        const value = String(args.VALUE);
        const me = this._connected ? this.me : 0;
        if (!this.shared.has(me)) this.shared.set(me, new Map());
        if (this.shared.get(me).get(name) === value) return;
        this.shared.get(me).set(name, value);
        const h = host();
        if (h) h.setShared(name, value);
    }
    shared (args) {
        const n = Math.floor(Number(args.N));
        const m = this.shared.get(n === this.me && this._connected ? this.me : n);
        if (!m) return '';
        const v = m.get(String(args.NAME));
        return v === undefined ? '' : v;
    }
    // direct / relay (online), local (same Wi-Fi), me, or empty when there is no such player
    link (args) {
        const n = Math.floor(Number(args.N));
        if (!this._connected || !this.players.has(n)) return '';
        if (n === this.me) return 'me';
        const l = this.links.get(n);
        return l ? l.kind : '';
    }
    ping (args) {
        const n = Math.floor(Number(args.N));
        if (!this._connected || n === this.me) return 0;
        const l = this.links.get(n);
        return l ? l.ping : 0;
    }
    setServer (args) {
        pcState.settings.server = String(args.ADDR);
    }
}

export default PocketNetBlocks;
