// The "3DS" block category. Opcodes and argument names must match app/compiler/ops.js.
// On the PC these blocks are simulated so a game can be tried in the editor.
import {isDualStage, pcState, stageScreen} from './state';
import {buttonMask, hasBits} from './buttons';

// the virtual 3DS, when it's open (it reports exactly what the 3DS player reads)
const sim = () => (pcState.sim.open ? pcState.sim : null);
const cround = v => Math.sign(v) * Math.round(Math.abs(v));   // C's round()
// hidCircleRead units (about +-150) -> -100..100, as the player does (integer division, then clamp)
const stickValue = raw => Math.max(-100, Math.min(100, Math.trunc(raw * 100 / 150)));

const BlockType = {COMMAND: 'command', REPORTER: 'reporter', BOOLEAN: 'Boolean', HAT: 'hat'};
const ArgumentType = {NUMBER: 'number', STRING: 'string'};

const COLOR = '#e5383b';

// 3DS button -> keyboard keys used when testing on the PC
export const PC_KEYS = {
    'A': ['space', 'x'],
    'B': ['z'],
    'X': ['f'],
    'Y': ['c'],
    'L': ['q'],
    'R': ['e'],
    'ZL': ['1'],
    'ZR': ['3'],
    'START': ['enter'],
    'SELECT': ['backspace'],
    'up': ['up arrow', 'w'],
    'down': ['down arrow', 's'],
    'left': ['left arrow', 'a'],
    'right': ['right arrow', 'd'],
    'D-pad up': ['up arrow'],
    'D-pad down': ['down arrow'],
    'D-pad left': ['left arrow'],
    'D-pad right': ['right arrow'],
    'circle pad up': ['w'],
    'circle pad down': ['s'],
    'circle pad left': ['a'],
    'circle pad right': ['d'],
    'C-stick up': ['i'],
    'C-stick down': ['k'],
    'C-stick left': ['j'],
    'C-stick right': ['l']
};

const iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40">
<rect x="7" y="2" width="26" height="17" rx="3" fill="#fff"/><rect x="10" y="5" width="20" height="11" rx="1" fill="${COLOR}"/>
<rect x="7" y="21" width="26" height="17" rx="3" fill="#fff"/><rect x="12" y="24" width="16" height="11" rx="1" fill="${COLOR}"/>
<circle cx="10.5" cy="29.5" r="1.6" fill="#888"/><circle cx="29.5" cy="29.5" r="1.6" fill="#888"/></svg>`;
const iconURI = `data:image/svg+xml;base64,${btoa(iconSvg)}`;
// the category list has a white background, so its icon gets a red disc behind the console
const menuSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40">
<circle cx="20" cy="20" r="19" fill="${COLOR}" stroke="#b02a2d" stroke-width="1.5"/>
<g transform="translate(9.5 8) scale(0.525)">
<rect x="7" y="2" width="26" height="17" rx="3" fill="#fff"/><rect x="10" y="5" width="20" height="11" rx="1" fill="${COLOR}"/>
<rect x="7" y="21" width="26" height="17" rx="3" fill="#fff"/><rect x="12" y="24" width="16" height="11" rx="1" fill="${COLOR}"/></g></svg>`;
const menuIconURI = `data:image/svg+xml;base64,${btoa(menuSvg)}`;

const toNum = v => {
    const n = Number(v);
    return Number.isNaN(n) ? 0 : n;
};

const saveKey = vm => {
    const title = (pcState.settings && pcState.settings.title) || 'game';
    return `pocketblocks-save:${title}`;
};

const makeWav = (samples, rate) => {
    const b = new ArrayBuffer(44 + (samples.length * 2));
    const v = new DataView(b);
    const s = (o, t) => {
        for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i));
    };
    s(0, 'RIFF'); v.setUint32(4, 36 + (samples.length * 2), true); s(8, 'WAVE'); s(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true);
    v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); s(36, 'data');
    v.setUint32(40, samples.length * 2, true);
    for (let i = 0; i < samples.length; i++) {
        v.setInt16(44 + (i * 2), Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), true);
    }
    return new Uint8Array(b);
};

class Pocket3DSBlocks {
    constructor (runtime) {
        this.runtime = runtime;
        // a game starts with both screen lights on
        runtime.on('PROJECT_START', () => {
            if (!pcState.backlight[0] || !pcState.backlight[1]) {
                pcState.backlight = [true, true];
                pcState.changed('backlight');
            }
        });
        this._battery = 100;
        this._charging = false;
        if (typeof navigator !== 'undefined' && navigator.getBattery) {
            navigator.getBattery().then(b => {
                const upd = () => {
                    this._battery = Math.round(b.level * 100);
                    this._charging = b.charging;
                };
                upd();
                b.addEventListener('levelchange', upd);
                b.addEventListener('chargingchange', upd);
            }).catch(() => {});
        }
    }

    static get vm () {
        return pcState.vm;
    }

    getInfo () {
        const buttons = Object.keys(PC_KEYS).concat(['any']);
        return {
            id: 'n3ds',
            name: '3DS',
            color1: COLOR,
            color2: '#cf2f32',
            color3: '#b02528',
            menuIconURI,
            blockIconURI: iconURI,
            blocks: [
                {opcode: 'whenButton', blockType: BlockType.HAT, isEdgeActivated: true, text: 'when [BUTTON] button pressed',
                    arguments: {BUTTON: {type: ArgumentType.STRING, menu: 'buttonsField', defaultValue: 'A'}}},
                {opcode: 'buttonPressed', blockType: BlockType.BOOLEAN, text: '[BUTTON] button pressed?',
                    arguments: {BUTTON: {type: ArgumentType.STRING, menu: 'buttons', defaultValue: 'A'}}},
                {opcode: 'circlePad', blockType: BlockType.REPORTER, text: 'circle pad [AXIS]',
                    arguments: {AXIS: {type: ArgumentType.STRING, menu: 'xy', defaultValue: 'x'}}},
                {opcode: 'cStick', blockType: BlockType.REPORTER, text: 'C-stick [AXIS]',
                    arguments: {AXIS: {type: ArgumentType.STRING, menu: 'xy', defaultValue: 'x'}}},
                '---',
                {opcode: 'touchX', blockType: BlockType.REPORTER, text: 'touch x'},
                {opcode: 'touchY', blockType: BlockType.REPORTER, text: 'touch y'},
                {opcode: 'isTouching', blockType: BlockType.BOOLEAN, text: 'touching the touch screen?'},
                '---',
                {opcode: 'goToScreen', blockType: BlockType.COMMAND, text: 'go to [SCREEN] screen', filter: ['sprite'],
                    arguments: {SCREEN: {type: ArgumentType.STRING, menu: 'screens', defaultValue: 'bottom'}}},
                {opcode: 'currentScreen', blockType: BlockType.REPORTER, text: 'screen', filter: ['sprite']},
                {opcode: 'setDepth', blockType: BlockType.COMMAND, text: 'set 3D depth to [DEPTH]', filter: ['sprite'],
                    arguments: {DEPTH: {type: ArgumentType.NUMBER, defaultValue: 10}}},
                {opcode: 'changeDepth', blockType: BlockType.COMMAND, text: 'change 3D depth by [DEPTH]', filter: ['sprite'],
                    arguments: {DEPTH: {type: ArgumentType.NUMBER, defaultValue: 1}}},
                {opcode: 'depth', blockType: BlockType.REPORTER, text: '\u200b3D depth', filter: ['sprite']},
                {opcode: 'slider3D', blockType: BlockType.REPORTER, text: '\u200b3D slider'},
                {opcode: 'is3D', blockType: BlockType.BOOLEAN, text: '\u200b3D on?'},
                '---',
                {opcode: 'whenShaken', blockType: BlockType.HAT, isEdgeActivated: false, text: 'when 3DS is shaken'},
                {opcode: 'tilt', blockType: BlockType.REPORTER, text: 'tilt [DIR]',
                    arguments: {DIR: {type: ArgumentType.STRING, menu: 'tilt', defaultValue: 'left/right'}}},
                {opcode: 'gyro', blockType: BlockType.REPORTER, text: 'gyro spin speed [AXIS]',
                    arguments: {AXIS: {type: ArgumentType.STRING, menu: 'gyroAxes', defaultValue: 'yaw'}}},
                {opcode: 'accel', blockType: BlockType.REPORTER, text: 'accelerometer [AXIS]',
                    arguments: {AXIS: {type: ArgumentType.STRING, menu: 'xyz', defaultValue: 'x'}}},
                '---',
                {opcode: 'cameraShow', blockType: BlockType.COMMAND, text: 'show [CAMERA] camera on [SCREEN] screen',
                    arguments: {
                        CAMERA: {type: ArgumentType.STRING, menu: 'cameras', defaultValue: 'outer'},
                        SCREEN: {type: ArgumentType.STRING, menu: 'screens', defaultValue: 'top'}
                    }},
                {opcode: 'takePhoto', blockType: BlockType.COMMAND, text: 'take photo with [CAMERA] camera as costume',
                    arguments: {CAMERA: {type: ArgumentType.STRING, menu: 'photoCameras', defaultValue: 'outer'}}},
                {opcode: 'recordSound', blockType: BlockType.COMMAND, text: 'record sound for [SECS] seconds',
                    arguments: {SECS: {type: ArgumentType.NUMBER, defaultValue: 3}}},
                '---',
                {opcode: 'saveData', blockType: BlockType.COMMAND, text: 'save [VALUE] as [KEY]',
                    arguments: {VALUE: {type: ArgumentType.STRING, defaultValue: '0'}, KEY: {type: ArgumentType.STRING, defaultValue: 'high score'}}},
                {opcode: 'loadData', blockType: BlockType.REPORTER, text: 'saved [KEY]',
                    arguments: {KEY: {type: ArgumentType.STRING, defaultValue: 'high score'}}},
                '---',
                {opcode: 'battery', blockType: BlockType.REPORTER, text: 'battery level'},
                {opcode: 'charging', blockType: BlockType.BOOLEAN, text: 'charging?'},
                {opcode: 'wifiStrength', blockType: BlockType.REPORTER, text: 'Wi-Fi signal'},
                {opcode: 'steps', blockType: BlockType.REPORTER, text: 'step count'},
                {opcode: 'headphones', blockType: BlockType.BOOLEAN, text: 'headphones plugged in?'},
                {opcode: 'isNew3DS', blockType: BlockType.BOOLEAN, text: 'New 3DS?'},
                {opcode: 'backlight', blockType: BlockType.COMMAND, text: 'turn [SCREEN] screen light [ONOFF]',
                    arguments: {
                        SCREEN: {type: ArgumentType.STRING, menu: 'screens', defaultValue: 'bottom'},
                        ONOFF: {type: ArgumentType.STRING, menu: 'onoff', defaultValue: 'off'}
                    }}
            ],
            menus: {
                buttons: {acceptReporters: true, items: buttons},
                buttonsField: {acceptReporters: false, items: buttons},
                xy: {acceptReporters: false, items: ['x', 'y']},
                xyz: {acceptReporters: false, items: ['x', 'y', 'z']},
                gyroAxes: {acceptReporters: false, items: ['pitch', 'roll', 'yaw']},
                tilt: {acceptReporters: false, items: ['left/right', 'forward/back']},
                screens: {acceptReporters: true, items: ['top', 'bottom']},
                cameras: {acceptReporters: false, items: ['outer', 'inner', 'outer right', 'off']},
                photoCameras: {acceptReporters: false, items: ['outer', 'inner']},
                onoff: {acceptReporters: false, items: ['on', 'off']}
            }
        };
    }

    _keyDown (k) {
        const kb = this.runtime.ioDevices.keyboard;
        return kb.getKeyIsDown(k);
    }
    _button (name) {
        const s = sim();
        if (s) return hasBits(s.bits, buttonMask(name));
        if (String(name).toLowerCase() === 'any') {
            return Object.keys(PC_KEYS).some(b => this._button(b));
        }
        const key = Object.keys(PC_KEYS).find(k => k.toLowerCase() === String(name).toLowerCase());
        if (!key) return false;
        return PC_KEYS[key].some(k => this._keyDown(k));
    }

    whenButton (args) {
        return this._button(args.BUTTON);
    }
    buttonPressed (args) {
        return this._button(args.BUTTON);
    }
    circlePad (args) {
        const s = sim();
        if (s) return stickValue(args.AXIS === 'y' ? s.cpad.y : s.cpad.x);
        const y = args.AXIS === 'y';
        const pos = y ? (this._keyDown('w') || this._keyDown('up arrow')) : (this._keyDown('d') || this._keyDown('right arrow'));
        const neg = y ? (this._keyDown('s') || this._keyDown('down arrow')) : (this._keyDown('a') || this._keyDown('left arrow'));
        return (pos ? 100 : 0) - (neg ? 100 : 0);
    }
    cStick (args) {
        const s = sim();
        if (s) return stickValue(args.AXIS === 'y' ? s.cstick.y : s.cstick.x);
        const y = args.AXIS === 'y';
        const pos = this._keyDown(y ? 'i' : 'l');
        const neg = this._keyDown(y ? 'k' : 'j');
        return (pos ? 100 : 0) - (neg ? 100 : 0);
    }

    // touch screen on the PC = the mouse over the bottom screen
    _touch () {
        const m = this.runtime.ioDevices.mouse;
        const x = m.getScratchX();
        const y = m.getScratchY();
        if (isDualStage(this.runtime)) {
            return {on: y < 0 && Math.abs(x) <= 160, px: Math.round(x + 160), py: Math.round(-y), down: m.getIsDown()};
        }
        return {on: true, px: Math.round((x / 1.5) + 160), py: Math.round(120 - (y / 1.5)), down: m.getIsDown()};
    }
    touchX () {
        const s = sim();
        if (s) return s.touch.down ? s.touch.px : 0;
        const t = this._touch();
        return t.on && t.down ? Math.max(0, Math.min(319, t.px)) : 0;
    }
    touchY () {
        const s = sim();
        if (s) return s.touch.down ? s.touch.py : 0;
        const t = this._touch();
        return t.on && t.down ? Math.max(0, Math.min(239, t.py)) : 0;
    }
    isTouching () {
        const s = sim();
        if (s) return s.touch.down;
        const t = this._touch();
        return t.on && t.down;
    }

    goToScreen (args, util) {
        const t = util.target;
        if (!isDualStage(this.runtime)) return;
        const bottom = String(args.SCREEN).toLowerCase() === 'bottom';
        if (bottom && t.y >= 0) t.setXY(Math.max(-160, Math.min(160, t.x)), t.y - 240);
        else if (!bottom && t.y < 0) t.setXY(t.x, t.y + 240);
    }
    currentScreen (args, util) {
        return stageScreen(this.runtime, util.target.y);
    }
    _setDepth (t, d) {
        if (!t.extensionStorage) t.extensionStorage = {};
        t.extensionStorage.n3ds = Object.assign({}, t.extensionStorage.n3ds, {depth: d});
        pcState.depthChanged();
    }
    _getDepth (t) {
        const s = t.extensionStorage && t.extensionStorage.n3ds;
        if (s && typeof s.depth === 'number') return s.depth;
        // clones start with their parent's depth
        if (t.sprite && t.sprite.clones && t.sprite.clones[0] !== t) {
            const o = t.sprite.clones[0];
            const os = o.extensionStorage && o.extensionStorage.n3ds;
            if (os && typeof os.depth === 'number') return os.depth;
        }
        return 0;
    }
    setDepth (args, util) {
        this._setDepth(util.target, toNum(args.DEPTH));
    }
    changeDepth (args, util) {
        this._setDepth(util.target, this._getDepth(util.target) + toNum(args.DEPTH));
    }
    depth (args, util) {
        return this._getDepth(util.target);
    }
    slider3D () {
        const s = sim();
        if (s) return Math.floor((s.slider * 100) + 0.5);
        return pcState.anaglyph ? 100 : 0;
    }
    is3D () {
        const s = sim();
        if (s) return s.slider > 0;
        return pcState.anaglyph;
    }

    // Motion, as the 3DS player reads it: accelerometer in g (x right, y out of the touch screen, z towards you;
    // lying flat reads 0, -1, 0), tilt in degrees from it, gyro in degrees per second. Without the virtual 3DS
    // the console just lies still and flat.
    whenShaken () {
        return true;      // only started by a shake (the virtual 3DS calls startHats when it feels one)
    }
    tilt (args) {
        const a = sim() ? sim().accel : {x: 0, y: -1, z: 0};
        const fb = String(args.DIR).indexOf('forward') >= 0;
        const deg = fb ? Math.atan2(a.z, Math.hypot(a.x, a.y)) : Math.atan2(a.x, Math.hypot(a.y, a.z));
        return cround(deg * 180 / Math.PI);
    }
    gyro (args) {
        const s = sim();
        if (!s) return 0;
        const axis = String(args.AXIS).toLowerCase();
        // pitch = turning about x (nose up/down), yaw = about y (turning flat on a table), roll = about z
        const v = axis === 'pitch' || axis === 'x' ? s.gyro.x : (axis === 'roll' ? s.gyro.z : s.gyro.y);
        return cround(v * 10) / 10;
    }
    accel (args) {
        const a = sim() ? sim().accel : {x: 0, y: -1, z: 0};
        const v = args.AXIS === 'x' ? a.x : (args.AXIS === 'y' ? a.y : a.z);
        return cround(v * 100) / 100;
    }

    cameraShow (args) {
        const video = this.runtime.ioDevices.video;
        if (!video) return;
        if (args.CAMERA === 'off') {
            video.disableVideo();
            return;
        }
        video.enableVideo();
        video.mirror = args.CAMERA === 'inner';
        video.setPreviewGhost(0);
    }
    takePhoto (args, util) {
        const video = this.runtime.ioDevices.video;
        const vm = pcState.vm;
        if (!video || !vm) return;
        const wasOn = video.videoReady;
        if (!wasOn) video.enableVideo();
        return new Promise(resolve => {
            const grab = tries => {
                const frame = video.getFrame({format: 'canvas', dimensions: [480, 360]});
                if (!frame) {
                    if (tries > 40) return resolve();
                    return setTimeout(() => grab(tries + 1), 100);
                }
                // 3DS photos are 400 x 240
                const c = document.createElement('canvas');
                c.width = 400; c.height = 240;
                c.getContext('2d').drawImage(frame, 40, 60, 400, 240, 0, 0, 400, 240);
                if (!wasOn) video.disableVideo();
                c.toBlob(blob => {
                    blob.arrayBuffer().then(buf => {
                        const storage = this.runtime.storage;
                        const asset = storage.createAsset(storage.AssetType.ImageBitmap, storage.DataFormat.PNG,
                            new Uint8Array(buf), null, true);
                        const target = util.target;
                        const old = target.getCostumeIndexByName('photo');
                        if (old >= 0 && target.getCostumes().length > 1) target.deleteCostume(old);
                        const costume = {name: 'photo', dataFormat: 'png', asset, assetId: asset.assetId,
                            md5: `${asset.assetId}.png`, bitmapResolution: 1, rotationCenterX: 200, rotationCenterY: 120};
                        vm.addCostume(costume.md5, costume, target.id).then(() => {
                            target.setCostume(target.getCostumeIndexByName('photo'));
                            resolve();
                        }, () => resolve());
                    });
                });
            };
            grab(0);
        });
    }
    recordSound (args, util) {
        const vm = pcState.vm;
        const secs = Math.max(0.1, Math.min(30, toNum(args.SECS)));
        if (!vm || !navigator.mediaDevices) return;
        return navigator.mediaDevices.getUserMedia({audio: true}).then(stream => new Promise(resolve => {
            const ctx = new AudioContext();
            const src = ctx.createMediaStreamSource(stream);
            const proc = ctx.createScriptProcessor(4096, 1, 1);
            const chunks = [];
            proc.onaudioprocess = e => chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
            src.connect(proc);
            proc.connect(ctx.destination);
            setTimeout(() => {
                proc.disconnect(); src.disconnect();
                stream.getTracks().forEach(t => t.stop());
                const rate = ctx.sampleRate;
                ctx.close();
                const n = chunks.reduce((a, c) => a + c.length, 0);
                const all = new Float32Array(n);
                let o = 0;
                for (const c of chunks) {
                    all.set(c, o); o += c.length;
                }
                const storage = this.runtime.storage;
                const asset = storage.createAsset(storage.AssetType.Sound, storage.DataFormat.WAV, makeWav(all, rate), null, true);
                const sound = {name: 'recording', dataFormat: 'wav', asset, assetId: asset.assetId, md5: `${asset.assetId}.wav`,
                    rate, sampleCount: n};
                vm.addSound(sound, util.target.id).then(resolve, resolve);
            }, secs * 1000);
        })).catch(() => {});
    }

    saveData (args) {
        let all = {};
        try {
            all = JSON.parse(localStorage.getItem(saveKey()) || '{}');
        } catch (e) { /* start fresh */ }
        all[String(args.KEY)] = String(args.VALUE);
        localStorage.setItem(saveKey(), JSON.stringify(all));
    }
    loadData (args) {
        try {
            const all = JSON.parse(localStorage.getItem(saveKey()) || '{}');
            const v = all[String(args.KEY)];
            return typeof v === 'string' ? v : '';
        } catch (e) {
            return '';
        }
    }

    battery () {
        return this._battery;
    }
    charging () {
        return this._charging;
    }
    wifiStrength () {
        return typeof navigator !== 'undefined' && navigator.onLine ? 3 : 0;
    }
    steps () {
        return 0;
    }
    headphones () {
        return false;
    }
    isNew3DS () {
        return true;
    }
    backlight (args) {
        const i = String(args.SCREEN).toLowerCase() === 'bottom' ? 1 : 0;
        const on = String(args.ONOFF).toLowerCase() !== 'off';
        if (pcState.backlight[i] === on) return;
        pcState.backlight = pcState.backlight.slice();
        pcState.backlight[i] = on;
        pcState.changed('backlight');
    }
}

export default Pocket3DSBlocks;
