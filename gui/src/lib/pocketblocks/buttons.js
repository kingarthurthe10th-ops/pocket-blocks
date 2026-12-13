// 3DS button bits and the key map, exactly as app/compiler/compile.js and the 3DS player use them, so the
// virtual 3DS can report buttons and fire "when key pressed" the same way the console does.
export const BITS = {
    A: 1 << 0, B: 1 << 1, SELECT: 1 << 2, START: 1 << 3, DRIGHT: 1 << 4, DLEFT: 1 << 5, DUP: 1 << 6, DDOWN: 1 << 7,
    R: 1 << 8, L: 1 << 9, X: 1 << 10, Y: 1 << 11, ZL: 1 << 14, ZR: 1 << 15, TOUCH: 1 << 20,
    CSTICK_RIGHT: 1 << 24, CSTICK_LEFT: 1 << 25, CSTICK_UP: 1 << 26, CSTICK_DOWN: 1 << 27,
    CPAD_RIGHT: 1 << 28, CPAD_LEFT: 1 << 29, CPAD_UP: 1 << 30, CPAD_DOWN: (1 << 31) >>> 0
};

export const buttonMask = name => {
    const B = BITS;
    switch (String(name).toLowerCase()) {
    case 'a': return B.A;
    case 'b': return B.B;
    case 'x': return B.X;
    case 'y': return B.Y;
    case 'l': return B.L;
    case 'r': return B.R;
    case 'zl': return B.ZL;
    case 'zr': return B.ZR;
    case 'start': return B.START;
    case 'select': return B.SELECT;
    case 'up': return (B.DUP | B.CPAD_UP) >>> 0;
    case 'down': return (B.DDOWN | B.CPAD_DOWN) >>> 0;
    case 'left': return (B.DLEFT | B.CPAD_LEFT) >>> 0;
    case 'right': return (B.DRIGHT | B.CPAD_RIGHT) >>> 0;
    case 'd-pad up': return B.DUP;
    case 'd-pad down': return B.DDOWN;
    case 'd-pad left': return B.DLEFT;
    case 'd-pad right': return B.DRIGHT;
    case 'circle pad up': return B.CPAD_UP;
    case 'circle pad down': return B.CPAD_DOWN;
    case 'circle pad left': return B.CPAD_LEFT;
    case 'circle pad right': return B.CPAD_RIGHT;
    case 'c-stick up': return B.CSTICK_UP;
    case 'c-stick down': return B.CSTICK_DOWN;
    case 'c-stick left': return B.CSTICK_LEFT;
    case 'c-stick right': return B.CSTICK_RIGHT;
    case 'any': return (0xFFFFFFFF & ~B.TOUCH) >>> 0;
    }
    return 0;
};

export const hasBits = (bits, mask) => ((bits & mask) >>> 0) !== 0;

// Scratch key -> 3DS buttons (the compiler's DEFAULT_KEYMAP; a project's own key map is merged over it)
export const DEFAULT_KEYMAP = {
    'space': ['A'], 'up arrow': ['up'], 'down arrow': ['down'], 'left arrow': ['left'], 'right arrow': ['right'],
    'w': ['up'], 'a': ['left'], 's': ['down'], 'd': ['right'],
    'enter': ['START'], 'z': ['B'], 'x': ['A'], 'c': ['Y'], 'shift': ['R'], 'q': ['L'], 'e': ['R'], 'f': ['X'], 'r': ['Y']
};

export const keymapMasks = settings => {
    const map = Object.assign({}, DEFAULT_KEYMAP, (settings && settings.keymap) || {});
    return Object.entries(map).map(([key, btns]) => [key, (btns || []).reduce((m, b) => (m | buttonMask(b)) >>> 0, 0)]);
};

// Scratch key names <-> KeyboardEvent.key
const NAMED = {
    'space': ' ', 'up arrow': 'ArrowUp', 'down arrow': 'ArrowDown', 'left arrow': 'ArrowLeft',
    'right arrow': 'ArrowRight', 'enter': 'Enter', 'backspace': 'Backspace', 'shift': 'Shift'
};
export const scratchKeyToJs = k => NAMED[k] || k;
export const jsKeyToScratch = k => {
    for (const [s, j] of Object.entries(NAMED)) if (j === k) return s;
    return k && k.length === 1 ? k.toLowerCase() : null;
};
