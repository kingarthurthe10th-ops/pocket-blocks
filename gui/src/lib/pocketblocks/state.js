// Shared Pocket Blocks editor state, and the 3DS settings stored inside the project.
export const SETTINGS_MARKER = 'Pocket Blocks 3DS settings';
export const DUAL_W = 400;
export const DUAL_H = 480;

export const DEFAULT_SETTINGS = {
    title: '',
    author: '',
    description: '',
    server: '',
    fps60: false,
    classicMirror: true,
    p2p: true,
    keymap: null
};

const listeners = new Set();

export const pcState = {
    vm: null,
    projectTitle: '',
    anaglyph: false,
    mirrorCanvas: null,
    settings: Object.assign({}, DEFAULT_SETTINGS),
    // screen lights (the "turn screen light" block): top, bottom
    backlight: [true, true],
    // the virtual 3DS (virtual3ds.js): while open, the 3DS blocks read it instead of the keyboard
    sim: {
        open: false,
        bits: 0,
        cpad: {x: 0, y: 0},
        cstick: {x: 0, y: 0},
        accel: {x: 0, y: -1, z: 0},
        gyro: {x: 0, y: 0, z: 0},
        slider: 0,
        touch: {down: false, px: 0, py: 0}
    },
    depthChanged () {
        for (const l of listeners) l('depth');
    },
    changed (what) {
        for (const l of listeners) l(what);
    },
    listen (fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
    }
};

export const isDualStage = runtime => runtime.stageWidth === DUAL_W && runtime.stageHeight === DUAL_H;

export const stageScreen = (runtime, y) => (isDualStage(runtime) && y < 0 ? 'bottom' : 'top');

const findSettingsComment = vm => {
    const stage = vm.runtime.getTargetForStage();
    if (!stage) return null;
    for (const c of Object.values(stage.comments)) {
        if (typeof c.text === 'string' && c.text.startsWith(SETTINGS_MARKER)) return c;
    }
    return null;
};

export const readSettings = vm => {
    const c = findSettingsComment(vm);
    let s = {};
    if (c) {
        try {
            s = JSON.parse(c.text.slice(c.text.indexOf('{')));
        } catch (e) {
            s = {};
        }
    }
    const out = Object.assign({}, DEFAULT_SETTINGS, s);
    if (!out.title) out.title = vm.runtime.pbProjectTitle || 'My 3DS game';
    return out;
};

// only what the project itself stores (no defaults filled in): merge into this when changing a few settings
export const readStoredSettings = vm => {
    const c = findSettingsComment(vm);
    if (!c) return {};
    try {
        return JSON.parse(c.text.slice(c.text.indexOf('{')));
    } catch (e) {
        return {};
    }
};
export const updateSettings = (vm, changes) => writeSettings(vm, Object.assign(readStoredSettings(vm), changes));

export const writeSettings = (vm, settings) => {
    const stage = vm.runtime.getTargetForStage();
    if (!stage) return;
    const clean = {};
    for (const k of Object.keys(settings)) {
        if (settings[k] !== null && settings[k] !== '' && settings[k] !== undefined) clean[k] = settings[k];
    }
    const text = `${SETTINGS_MARKER}\n${JSON.stringify(clean)}`;
    const c = findSettingsComment(vm);
    if (c) {
        c.text = text;
    } else {
        // a minimised workspace comment, out of the way
        stage.createComment(`pb-settings-${Date.now()}`, null, text, -400, 0, 300, 150, true);
    }
    pcState.settings = Object.assign({}, DEFAULT_SETTINGS, clean);
    vm.runtime.emitProjectChanged();
    if (vm.editingTarget === stage) vm.emitWorkspaceUpdate();
    pcState.changed('settings');
};

// The title that becomes the 3DS game's name; rooms only match games with the same title.
export const gameTitle = (vm, projectTitle) => {
    const s = readSettings(vm);
    return (s.title && s.title !== 'My 3DS game' ? s.title : projectTitle) || s.title || 'My 3DS game';
};

// A normal Scratch project (480 x 360) is shown in the editor the way the 3DS shows it: inside the two screens
// (a 400 x 480 box), shrunk to 320 x 240 on the top screen with a copy on the touch screen.
export const isClassicSize = s => !!s && s.width === 480 && s.height === 360;
export const previewStageSize = s => (isClassicSize(s) ? {width: DUAL_W, height: DUAL_H} : s);
