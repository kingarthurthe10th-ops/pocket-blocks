// The virtual 3DS: a 3D console in a window over the editor that plays the project the way the 3DS does.
// - Its buttons, circle pad, C-stick, touch screen and 3D slider feed the 3DS blocks (and "when key pressed",
//   through the project's key map, exactly like the console).
// - Turning it (drag) is real motion: the tilt / accelerometer / gyro blocks read what a 3DS would, using the same
//   model as the Azahar emulator (accelerometer = gravity in the console's frame: x right, y out of the touch
//   screen, z towards you; gyro = spin speed in that frame, degrees per second).
// - The top screen is drawn in layers, one per run of sprites with the same 3D depth, each floating at the
//   distance the 3DS's stereo picture puts it, so looking at the screen from the side shows the 3D.
import * as THREE from 'three';
import {RoomEnvironment} from 'three/examples/jsm/environments/RoomEnvironment.js';
import {RoundedBoxGeometry} from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import {pcState, isDualStage} from './state';
import {depthOf} from './anaglyph';
import {PC_KEYS} from './n3ds-extension';
import {BITS, buttonMask, hasBits, keymapMasks, scratchKeyToJs, jsKeyToScratch} from './buttons';

// ---------------------------------------------------------------- physical model
// One unit = one top-screen pixel (about 0.19 mm). The stereo picture shifts each eye by depth x slider x 0.5 px;
// seen from a normal distance (30 cm, eyes 6.3 cm apart) that puts the picture this far in front of the screen.
const PX_MM = 0.19;
const EYE = 63 / PX_MM;
const VIEW = 300 / PX_MM;
export const depthToHeight = (depth, slider) => {
    const c = depth * slider;            // crossed disparity in pixels (both eyes' shifts together)
    let z;
    if (c >= 0) z = VIEW * c / (EYE + c);
    else z = -VIEW * (-c) / Math.max(EYE + c, EYE * 0.05);
    return Math.max(-900, Math.min(900, z));
};

const STICK_MAX = 150;                   // hidCircleRead range at full deflection (the player divides by 150)
const STICK_KEY = 40;                    // past this the console also reports the direction as a button
const CAPTURE_SCALE = 2;                 // screens are captured at twice the 3DS resolution (sharper when zoomed in)

const cround = v => Math.sign(v) * Math.round(Math.abs(v));   // C's round(): halves away from zero

// ---------------------------------------------------------------- state shared with the 3DS blocks
const S = pcState.sim;
let vm = null;
let ui = null;                           // the open window (null when closed)

// ---------------------------------------------------------------- capturing the stage
const cap = {fbo: null, tex: null, w: 0, h: 0, flat: null, layers: [], version: 0, last: 0, dual: true, W: 400, H: 480};

const ensureFbo = (gl, w, h) => {
    if (cap.fbo && cap.w === w && cap.h === h) return;
    if (cap.fbo) {
        gl.deleteFramebuffer(cap.fbo);
        gl.deleteTexture(cap.tex);
    }
    cap.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, cap.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    cap.fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, cap.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, cap.tex, 0);
    cap.w = w;
    cap.h = h;
    cap.flat = new Uint8Array(w * h * 4);
    cap.layers = [];
};

// Draws the stage into our own buffer at 3DS resolution: once whole (both screens), and - when 3D is on - once per
// run of drawables that share a 3D depth, in painting order, for the top screen.
const capture = renderer => {
    const runtime = vm.runtime;
    const gl = renderer._gl;
    const W = runtime.stageWidth, H = runtime.stageHeight;
    const fw = W * CAPTURE_SCALE, fh = H * CAPTURE_SCALE;
    const dual = isDualStage(runtime);
    ensureFbo(gl, fw, fh);

    const depthById = new Map();
    let stageDepth = 0;
    for (const t of runtime.targets) {
        const d = depthOf(t);
        if (t.isStage) stageDepth = d;
        if (typeof t.drawableID === 'number') depthById.set(t.drawableID, d);
        const looks = t.getCustomState ? t.getCustomState('Scratch.looks') : null;
        if (looks && typeof looks.drawableId === 'number') depthById.set(looks.drawableId, d);   // speech bubble
    }
    const depthFor = id => (depthById.has(id) ? depthById.get(id) : stageDepth);   // pen, video: the stage's

    renderer._doExitDrawRegion();
    gl.bindFramebuffer(gl.FRAMEBUFFER, cap.fbo);
    gl.viewport(0, 0, fw, fh);
    const bg = renderer._backgroundColor4f;
    const paint = (filter, opaque) => {
        if (opaque) gl.clearColor(bg[0], bg[1], bg[2], bg[3]);
        else gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        renderer._drawThese(renderer._drawList, 'default', renderer._projection, {
            framebufferWidth: fw, framebufferHeight: fh, filter
        });
        renderer._doExitDrawRegion();
    };
    paint(null, true);
    gl.readPixels(0, 0, fw, fh, gl.RGBA, gl.UNSIGNED_BYTE, cap.flat);

    const layers = [];
    if (S.slider > 0 && pcState.backlight[0]) {
        // runs of consecutive visible drawables with the same depth, in painting order (as the 3DS paints them)
        const runs = [];
        for (const id of renderer._drawList) {
            const dr = renderer._allDrawables[id];
            if (!dr || !dr.skin || (!dr.getVisible() && id !== renderer._drawList[0])) continue;
            if (dual && id !== renderer._drawList[0]) {
                const b = dr.getFastBounds ? dr.getFastBounds() : null;
                if (b && b.top < 0) continue;           // only on the touch screen
            }
            const d = depthFor(id);
            if (runs.length && runs[runs.length - 1].depth === d) runs[runs.length - 1].ids.add(id);
            else runs.push({depth: d, ids: new Set([id])});
        }
        if (runs.length && !(runs.length === 1 && runs[0].depth === 0)) {
            const y0 = dual ? fh / 2 : 0, rows = dual ? fh / 2 : fh;
            runs.slice(0, 48).forEach((run, i) => {
                paint(id => run.ids.has(id), i === 0);
                const old = cap.layers[i];
                const data = old && old.data.length === fw * rows * 4 ? old.data : new Uint8Array(fw * rows * 4);
                gl.readPixels(0, y0, fw, rows, gl.RGBA, gl.UNSIGNED_BYTE, data);
                layers.push({depth: run.depth, data, w: fw, rows});
            });
        }
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, gl.canvas.width, gl.canvas.height);
    cap.layers = layers;
    cap.dual = dual;
    cap.W = W;
    cap.H = H;
    cap.version++;
};

let drawHooked = false;
const hookRenderer = renderer => {
    if (drawHooked || !renderer) return;
    drawHooked = true;
    const previous = renderer.draw;
    renderer.draw = function () {
        const wasDirty = this.dirty;
        const r = previous.call(this);
        if (S.open && (wasDirty || cap.version === 0)) {
            const now = performance.now();
            const gap = pcState.settings && pcState.settings.fps60 ? 15 : 31;   // the 3DS draws 30 (or 60) times a second
            if (now - cap.last >= gap) {
                cap.last = now;
                try {
                    capture(this);
                } catch (e) {
                    console.error('virtual 3DS capture failed', e);
                }
            } else {
                this.dirty = true;      // not yet: catch this change on the next frame
            }
        }
        return r;
    };
};

// ---------------------------------------------------------------- building the console
const BODY = '#d8353b';
const DARK = '#2b2e36';
const roundedRect = (w, h, r) => {
    const s = new THREE.Shape();
    const x = -w / 2, y = -h / 2;
    s.moveTo(x + r, y);
    s.lineTo(x + w - r, y);
    s.absarc(x + w - r, y + r, r, -Math.PI / 2, 0, false);
    s.lineTo(x + w, y + h - r);
    s.absarc(x + w - r, y + h - r, r, 0, Math.PI / 2, false);
    s.lineTo(x + r, y + h);
    s.absarc(x + r, y + h - r, r, Math.PI / 2, Math.PI, false);
    s.lineTo(x, y + r);
    s.absarc(x + r, y + r, r, Math.PI, Math.PI * 1.5, false);
    return s;
};
// a slab lying flat: top face at y = 0, w across (x), d deep (z)
const slab = (w, d, t, r, bevel) => {
    const g = new THREE.ExtrudeGeometry(roundedRect(w - (2 * bevel), d - (2 * bevel), r), {
        depth: t - (2 * bevel), bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 4, curveSegments: 14
    });
    g.rotateX(-Math.PI / 2);
    g.translate(0, -(t - bevel), 0);
    return g;
};
const flatShape = (w, h, r) => {
    const g = new THREE.ShapeGeometry(roundedRect(w, h, r), 12);
    g.rotateX(-Math.PI / 2);
    return g;
};
const canvasTex = (w, h, draw) => {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    draw(c.getContext('2d'), w, h);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    return t;
};
const labelTex = (text, size, color, w = 128, h = 128) => canvasTex(w, h, (g, cw, ch) => {
    g.fillStyle = color;
    g.font = `bold ${size}px "Helvetica Neue", Helvetica, Arial, sans-serif`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(text, cw / 2, (ch / 2) + (size * 0.04));
});
const decal = (tex, w, h, opacity = 1) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({
        map: tex, transparent: true, depthWrite: false, opacity, toneMapped: false,
        polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2
    }));
    m.rotation.x = -Math.PI / 2;
    return m;
};
const setUV = (geom, u0, v0, u1, v1) => {
    const uv = geom.attributes.uv;
    uv.setXY(0, u0, v1);
    uv.setXY(1, u1, v1);
    uv.setXY(2, u0, v0);
    uv.setXY(3, u1, v0);
    uv.needsUpdate = true;
};
const dataTex = (data, w, h) => {
    const t = new THREE.DataTexture(data, w, h, THREE.RGBAFormat, THREE.UnsignedByteType);
    t.colorSpace = THREE.SRGBColorSpace;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.generateMipmaps = true;
    t.anisotropy = 8;
    t.needsUpdate = true;
    return t;
};
const screenMaterial = extra => new THREE.MeshBasicMaterial(Object.assign({
    toneMapped: false, premultipliedAlpha: true, transparent: false
}, extra));

// layout (units: top-screen pixels). Bottom half: 700 x 400, top face at y = 0, hinge at z = -200, you at +z.
const LAYOUT = {
    bottomScreen: {x: 0, z: -64, w: 320, h: 240},
    topScreen: {z: -182, w: 400, h: 240},          // in the lid, which runs from the hinge (z 0) to z -380
    cpad: {x: -258, z: -112, r: 42},
    dpad: {x: -258, z: 54},
    abxy: {x: 258, z: -2, gap: 46},
    cstick: {x: 196, z: -120},
    home: {x: 0, z: 112},
    start: {x: 296, z: 112},
    select: {x: 296, z: 146},
    slider: {x: 262, z0: -170, z1: -300},
    lidAngle: 152
};

const build = () => {
    const parts = {buttons: [], hits: [], bodies: []};
    const device = new THREE.Group();
    parts.device = device;
    const bodyMat = new THREE.MeshStandardMaterial({color: BODY, roughness: 0.4, metalness: 0.05, envMapIntensity: 0.55});
    const darkMat = new THREE.MeshStandardMaterial({color: DARK, roughness: 0.42, metalness: 0.05});
    const glossBlack = new THREE.MeshStandardMaterial({color: '#0b0c10', roughness: 0.16, metalness: 0.1});
    const black = new THREE.MeshBasicMaterial({color: '#000000'});

    // ---- bottom half
    const bottom = new THREE.Mesh(slab(700, 400, 52, 46, 7), bodyMat);
    device.add(bottom);
    parts.bodies.push(bottom);
    const L = LAYOUT;
    const bs = L.bottomScreen;
    const bezel = new THREE.Mesh(flatShape(350, 272, 14), glossBlack);
    bezel.position.set(bs.x, 0.4, bs.z);
    device.add(bezel);
    const botBase = new THREE.Mesh(new THREE.PlaneGeometry(bs.w, bs.h), black);
    botBase.rotation.x = -Math.PI / 2;
    botBase.position.set(bs.x, 0.7, bs.z);
    device.add(botBase);
    const botGeom = new THREE.PlaneGeometry(bs.w, bs.h);
    const botScreen = new THREE.Mesh(botGeom, screenMaterial({color: '#ffffff'}));
    botScreen.rotation.x = -Math.PI / 2;
    botScreen.position.set(bs.x, 0.9, bs.z);
    botScreen.userData.kind = 'touch';
    device.add(botScreen);
    parts.botScreen = botScreen;
    parts.hits.push(botScreen);
    const botOverlay = new THREE.Mesh(new THREE.PlaneGeometry(bs.w, bs.h), new THREE.MeshBasicMaterial({
        transparent: true, depthWrite: false, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4
    }));
    botOverlay.rotation.x = -Math.PI / 2;
    botOverlay.position.set(bs.x, 1.1, bs.z);
    device.add(botOverlay);
    parts.botOverlay = botOverlay;

    const addButton = (mesh, bits, rest, label) => {
        mesh.userData = {kind: 'button', bits, rest, label};
        device.add(mesh);
        parts.buttons.push(mesh);
        parts.hits.push(mesh);
        return mesh;
    };
    // ABXY (New 3DS colours: X blue, Y green, A red, B yellow, as letters on dark caps)
    const ab = L.abxy;
    for (const [name, dx, dz, col] of [['X', 0, -1, '#5d8cff'], ['B', 0, 1, '#f2c230'], ['Y', -1, 0, '#3fbf6a'], ['A', 1, 0, '#ff5a5a']]) {
        const btn = new THREE.Mesh(new THREE.CylinderGeometry(19, 20, 12, 40), darkMat);
        const y = 3;
        btn.position.set(ab.x + (dx * ab.gap), y, ab.z + (dz * ab.gap));
        const lab = decal(labelTex(name, 84, col), 30, 30);
        lab.position.y = 6.2;
        btn.add(lab);
        addButton(btn, BITS[name], y, name);
    }
    // START / SELECT / HOME
    const smallBtn = (w, d) => new THREE.Mesh(new RoundedBoxGeometry(w, 9, d, 3, Math.min(w, d) / 2.2), darkMat);
    for (const [name, pos] of [['START', L.start], ['SELECT', L.select]]) {
        const b = smallBtn(40, 14);
        b.position.set(pos.x, 1.5, pos.z);
        addButton(b, BITS[name], 1.5, name);
        const lab = decal(labelTex(name, 30, '#ffffffcc', 256, 48), 64, 12);
        lab.position.set(pos.x - 62, 0.6, pos.z);
        device.add(lab);
    }
    const home = smallBtn(66, 24);
    home.position.set(L.home.x, 1.5, L.home.z);
    const houseTex = canvasTex(128, 64, (g) => {
        g.strokeStyle = '#ffffffdd';
        g.lineWidth = 6;
        g.lineJoin = 'round';
        g.beginPath();
        g.moveTo(44, 34); g.lineTo(64, 16); g.lineTo(84, 34); g.lineTo(84, 52); g.lineTo(44, 52); g.closePath();
        g.stroke();
    });
    const houseLab = decal(houseTex, 40, 20);
    houseLab.position.y = 4.8;
    home.add(houseLab);
    home.userData = {kind: 'home'};
    device.add(home);
    parts.hits.push(home);
    parts.home = home;

    // D-pad: a cross that rocks towards the pressed direction; four invisible halves to press
    const dp = L.dpad;
    const cross = new THREE.Group();
    cross.position.set(dp.x, 2.5, dp.z);
    cross.add(new THREE.Mesh(new RoundedBoxGeometry(104, 11, 32, 3, 4), darkMat));
    cross.add(new THREE.Mesh(new RoundedBoxGeometry(32, 11, 104, 3, 4), darkMat));
    const arrowTex = canvasTex(64, 64, g => {
        g.fillStyle = '#ffffff55';
        g.beginPath(); g.moveTo(32, 18); g.lineTo(46, 40); g.lineTo(18, 40); g.closePath(); g.fill();
    });
    for (const [rx, rz, rot] of [[0, -36, 0], [0, 36, Math.PI], [-36, 0, Math.PI / 2], [36, 0, -Math.PI / 2]]) {
        const a = decal(arrowTex, 20, 20);
        a.position.set(rx, 5.8, rz);
        a.rotation.z = rot;
        cross.add(a);
    }
    device.add(cross);
    parts.cross = cross;
    const hitMat = new THREE.MeshBasicMaterial({visible: false});
    for (const [name, x, z, w, d] of [['DUP', 0, -34, 34, 40], ['DDOWN', 0, 34, 34, 40], ['DLEFT', -34, 0, 40, 34], ['DRIGHT', 34, 0, 40, 34]]) {
        const h = new THREE.Mesh(new THREE.BoxGeometry(w, 16, d), hitMat);
        h.position.set(dp.x + x, 3, dp.z + z);
        h.userData = {kind: 'button', bits: BITS[name], rest: null, label: name};
        device.add(h);
        parts.hits.push(h);
    }

    // circle pad and C-stick
    const cp = L.cpad;
    const well = new THREE.Mesh(new THREE.CircleGeometry(cp.r + 16, 48), new THREE.MeshStandardMaterial({color: '#1d1f25', roughness: 0.6}));
    well.rotation.x = -Math.PI / 2;
    well.position.set(cp.x, 0.5, cp.z);
    device.add(well);
    const padTex = canvasTex(256, 256, g => {
        const grd = g.createRadialGradient(128, 128, 20, 128, 128, 128);
        grd.addColorStop(0, '#4a4e58');
        grd.addColorStop(1, '#30333b');
        g.fillStyle = grd;
        g.fillRect(0, 0, 256, 256);
        g.strokeStyle = '#ffffff22';
        g.lineWidth = 3;
        for (let r = 30; r < 128; r += 22) {
            g.beginPath(); g.arc(128, 128, r, 0, Math.PI * 2); g.stroke();
        }
    });
    const padMat = new THREE.MeshStandardMaterial({map: padTex, roughness: 0.55});
    const pad = new THREE.Mesh(new THREE.CylinderGeometry(cp.r, cp.r + 2, 10, 48), [darkMat, padMat, darkMat]);
    pad.position.set(cp.x, 4, cp.z);
    pad.userData = {kind: 'stick', stick: 'cpad', reach: 46, slide: 12};
    device.add(pad);
    parts.pad = pad;
    parts.hits.push(pad);
    const cs = L.cstick;
    const nubBase = new THREE.Mesh(new THREE.CircleGeometry(16, 32), new THREE.MeshStandardMaterial({color: '#1d1f25', roughness: 0.6}));
    nubBase.rotation.x = -Math.PI / 2;
    nubBase.position.set(cs.x, 0.5, cs.z);
    device.add(nubBase);
    const nub = new THREE.Mesh(new THREE.CylinderGeometry(10, 12, 9, 28), new THREE.MeshStandardMaterial({color: '#555a66', roughness: 0.85}));
    nub.position.set(cs.x, 4, cs.z);
    nub.userData = {kind: 'stick', stick: 'cstick', reach: 30, slide: 0};
    device.add(nub);
    parts.nub = nub;
    parts.hits.push(nub);

    // shoulder buttons on the back edge
    const shoulder = (w, h, d) => new THREE.Mesh(new RoundedBoxGeometry(w, h, d, 3, 6), darkMat);
    for (const [name, x, w, h] of [['L', -284, 116, 26], ['R', 284, 116, 26], ['ZL', -172, 60, 20], ['ZR', 172, 60, 20]]) {
        const b = shoulder(w, h, 30);
        b.position.set(x, -20, -206);
        const lab = decal(labelTex(name, 60, '#ffffffcc', 128, 64), name.length > 1 ? 34 : 24, name.length > 1 ? 17 : 12);
        lab.position.y = (h / 2) + 0.3;
        b.add(lab);
        addButton(b, BITS[name], -20, name);
        b.userData.shoulder = true;
    }
    // little labels next to the D-pad and pad, like the console's
    const hinge = new THREE.Mesh(new THREE.CylinderGeometry(25, 25, 470, 28), bodyMat);
    hinge.rotation.z = Math.PI / 2;
    hinge.position.set(0, -14, -198);
    device.add(hinge);

    // ---- top half (lid), pivoting on the hinge
    const lidPivot = new THREE.Group();
    lidPivot.position.set(0, 0, -200);
    lidPivot.rotation.x = THREE.MathUtils.degToRad(180 - L.lidAngle);
    device.add(lidPivot);
    parts.lidPivot = lidPivot;
    const lid = new THREE.Mesh(slab(700, 380, 40, 46, 7), bodyMat);
    lid.position.z = -190;
    lidPivot.add(lid);
    parts.bodies.push(lid);
    const ts = L.topScreen;
    const topBezel = new THREE.Mesh(flatShape(470, 290, 16), glossBlack);
    topBezel.position.set(0, 0.4, ts.z);
    lidPivot.add(topBezel);
    const topBase = new THREE.Mesh(new THREE.PlaneGeometry(ts.w, ts.h), black);
    topBase.rotation.x = -Math.PI / 2;
    topBase.position.set(0, 0.7, ts.z);
    lidPivot.add(topBase);
    // the flat picture (3D off)
    const topGeom = new THREE.PlaneGeometry(ts.w, ts.h);
    const topScreen = new THREE.Mesh(topGeom, screenMaterial({color: '#ffffff'}));
    topScreen.rotation.x = -Math.PI / 2;
    topScreen.position.set(0, 0.9, ts.z);
    lidPivot.add(topScreen);
    parts.topScreen = topScreen;
    // the window the 3D layers are seen through: marks the screen in the stencil buffer where it's visible
    const win = new THREE.Mesh(new THREE.PlaneGeometry(ts.w, ts.h), new THREE.MeshBasicMaterial({
        colorWrite: false, depthWrite: false, stencilWrite: true, stencilRef: 1,
        stencilFunc: THREE.AlwaysStencilFunc, stencilZPass: THREE.ReplaceStencilOp
    }));
    win.rotation.x = -Math.PI / 2;
    win.position.set(0, 1.0, ts.z);
    win.renderOrder = 10;
    lidPivot.add(win);
    const layerGroup = new THREE.Group();
    layerGroup.position.set(0, 0.9, ts.z);
    lidPivot.add(layerGroup);
    parts.layerGroup = layerGroup;
    const topOverlay = new THREE.Mesh(new THREE.PlaneGeometry(ts.w, ts.h), new THREE.MeshBasicMaterial({
        transparent: true, depthWrite: false, depthTest: false, toneMapped: false,
        stencilWrite: true, stencilRef: 1, stencilFunc: THREE.EqualStencilFunc
    }));
    topOverlay.rotation.x = -Math.PI / 2;
    topOverlay.position.set(0, 1.1, ts.z);
    topOverlay.renderOrder = 400;
    lidPivot.add(topOverlay);
    parts.topOverlay = topOverlay;
    // inner camera, speakers, 3D slider + light
    const camDot = new THREE.Mesh(new THREE.CircleGeometry(7, 24), new THREE.MeshStandardMaterial({color: '#111', roughness: 0.1}));
    camDot.rotation.x = -Math.PI / 2;
    camDot.position.set(0, 0.6, -345);
    lidPivot.add(camDot);
    const grill = canvasTex(64, 128, g => {
        g.fillStyle = '#00000055';
        for (let y = 8; y < 128; y += 14) for (let x = 10; x < 64; x += 14) {
            g.beginPath(); g.arc(x, y, 3.2, 0, Math.PI * 2); g.fill();
        }
    });
    for (const sx of [-282, 282]) {
        const sp = decal(grill, 34, 70);
        sp.position.set(sx, 0.3, -214);
        lidPivot.add(sp);
    }
    const sl = L.slider;
    const track = new THREE.Mesh(flatShape(9, Math.abs(sl.z1 - sl.z0) + 18, 4), new THREE.MeshBasicMaterial({color: '#111318'}));
    track.position.set(sl.x, 0.5, (sl.z0 + sl.z1) / 2);
    track.userData.kind = 'slider';
    lidPivot.add(track);
    parts.hits.push(track);
    const knob = new THREE.Mesh(new RoundedBoxGeometry(22, 10, 14, 3, 4), darkMat);
    knob.position.set(sl.x, 3, sl.z0);
    knob.userData.kind = 'slider';
    lidPivot.add(knob);
    parts.knob = knob;
    parts.hits.push(knob);
    const sliderLab = decal(labelTex('3D', 60, '#ffffffbb', 128, 64), 26, 13);
    sliderLab.position.set(sl.x - 4, 0.4, sl.z1 - 26);
    lidPivot.add(sliderLab);
    const led = new THREE.Mesh(new THREE.CircleGeometry(4.5, 20), new THREE.MeshBasicMaterial({color: '#333', toneMapped: false}));
    led.rotation.x = -Math.PI / 2;
    led.position.set(sl.x + 14, 0.5, sl.z1 - 26);
    lidPivot.add(led);
    parts.led = led;
    parts.bodies.push(hinge);
    const backTex = labelTex('Pocket Blocks', 48, '#ffffffaa', 512, 96);
    const back = decal(backTex, 200, 38);
    back.rotation.x = Math.PI / 2;
    back.rotation.z = Math.PI;
    back.position.set(0, -40.4, -190);
    lidPivot.add(back);
    return parts;
};

// ---------------------------------------------------------------- monitors, as the 3DS player draws them
const rrect = (g, x, y, w, h, r, col) => {
    g.fillStyle = col;
    g.beginPath();
    g.moveTo(x + r, y);
    g.arcTo(x + w, y, x + w, y + h, r);
    g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r);
    g.arcTo(x, y, x + w, y, r);
    g.fill();
};
const monitorLabel = m => {
    const p = m.get('params') || {};
    const name = p.VARIABLE || p.LIST || m.get('opcode');
    const sprite = m.get('spriteName');
    return sprite ? `${sprite}: ${name}` : name;
};
const drawMonitors = (g, screen, classic) => {
    const k = g.canvas.width / (screen === 0 ? 400 : 320);
    g.setTransform(k, 0, 0, k, 0, 0);
    g.clearRect(0, 0, 400, 240);
    const font = px => `${px}px "Helvetica Neue", Helvetica, Arial, sans-serif`;
    const sc = classic ? 2 / 3 : 1;
    const sw = classic ? 400 : (screen ? 320 : 400);
    const orange = '#ff8c1a', bg = '#e6f0ff', edge = '#c4ccd9', dark = '#575e75';
    for (const m of vm.runtime._monitorState.valueSeq()) {
        if (!m.get('visible')) continue;
        const op = m.get('opcode');
        if (op !== 'data_variable' && op !== 'data_listcontents') continue;
        let x, y;
        if (classic) {
            x = (m.get('x') * sc) + (screen ? 0 : 40);
            y = m.get('y') * sc;
        } else {
            if (screen === 0 && m.get('y') >= 240) continue;
            if (screen === 1 && m.get('y') < 240) continue;
            x = Math.max(0, screen ? m.get('x') - 40 : m.get('x'));
            y = screen ? m.get('y') - 240 : m.get('y');
        }
        const label = monitorLabel(m);
        if (op === 'data_variable') {
            const val = String(m.get('value')).slice(0, 40);
            g.font = font(11);
            const vw = Math.max(30, g.measureText(val).width + 8);
            if (m.get('mode') === 'large') {
                if (x + vw + 4 > sw) x = Math.max(0, sw - vw - 4);
                rrect(g, x, y, vw + 4, 18, 4, orange);
                g.fillStyle = '#fff';
                g.textBaseline = 'middle';
                g.fillText(val, x + ((vw + 4 - g.measureText(val).width) / 2), y + 9.5);
            } else {
                const lw = g.measureText(label).width;
                const w = lw + vw + 14;
                if (x + w > sw) x = Math.max(0, sw - w);
                rrect(g, x - 1, y - 1, w + 2, 20, 4, edge);
                rrect(g, x, y, w, 18, 4, bg);
                g.fillStyle = dark;
                g.textBaseline = 'middle';
                g.fillText(label, x + 5, y + 9.5);
                rrect(g, x + lw + 9, y + 2, vw, 14, 4, orange);
                g.fillStyle = '#fff';
                g.fillText(val, x + lw + 9 + ((vw - g.measureText(val).width) / 2), y + 9.5);
            }
        } else {
            const items = m.get('value') || [];
            let w = m.get('width') > 0 ? m.get('width') * sc : 100;
            const h = m.get('height') > 0 ? m.get('height') * sc : 120;
            if (w > sw) w = sw;
            if (x + w > sw) x = Math.max(0, sw - w);
            rrect(g, x - 1, y - 1, w + 2, h + 2, 4, edge);
            rrect(g, x, y, w, h, 4, bg);
            g.textBaseline = 'top';
            g.font = font(11);
            g.fillStyle = dark;
            g.fillText(label, x + 4, y + 2);
            const rows = Math.floor((h - 34) / 15);
            g.font = font(9.5);
            for (let r = 0; r < rows && r < items.length; r++) {
                const ry = y + 16 + (r * 15);
                g.fillStyle = dark;
                g.fillText(String(r + 1), x + 3, ry + 1);
                g.fillStyle = orange;
                g.fillRect(x + 18, ry, w - 22, 13);
                g.fillStyle = '#fff';
                let it = String(items[r]);
                while (it.length && g.measureText(it).width > w - 26) it = it.slice(0, -1);
                g.fillText(it, x + 21, ry + 1);
            }
            g.fillStyle = dark;
            g.fillText(`length ${items.length}`, x + 4, y + h - 14);
        }
    }
};

// ---------------------------------------------------------------- the window
const STYLE = `
.pb-v3ds{position:fixed;right:18px;top:62px;width:600px;height:690px;min-width:340px;min-height:360px;z-index:4500;
 display:flex;flex-direction:column;border-radius:10px;overflow:hidden;resize:both;box-shadow:0 10px 40px rgba(0,0,0,0.45);
 font-family:"Helvetica Neue",Helvetica,Arial,sans-serif;background:#16181f}
.pb-v3ds-head{flex:none;height:40px;background:#e5383b;color:#fff;display:flex;align-items:center;gap:6px;padding:0 8px 0 14px;cursor:move;user-select:none}
.pb-v3ds-title{font-weight:bold;font-size:14px;flex:1}
.pb-v3ds-head button{border:none;border-radius:6px;background:rgba(0,0,0,0.18);color:#fff;font-size:12px;font-weight:bold;padding:6px 10px;cursor:pointer}
.pb-v3ds-head button:hover{background:rgba(0,0,0,0.3)}
.pb-v3ds-head button.pb-on{background:#fff;color:#e5383b}
.pb-v3ds-view{flex:1;position:relative;background:radial-gradient(ellipse at 50% 35%,#3a3f52 0%,#1b1d26 70%,#111218 100%);min-height:0}
.pb-v3ds-view canvas{position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none}
.pb-v3ds-hud{flex:none;background:#0f1117;color:#e8ecf5;font:11px/1.5 Consolas,monospace;padding:5px 12px;white-space:pre;overflow:hidden}
.pb-v3ds-help{flex:none;background:#1f2230;color:#aab1c4;font-size:11px;padding:6px 12px;line-height:1.4}
`;

const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
};

const isTyping = t => t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);

export const isVirtual3DSOpen = () => !!ui;

export const closeVirtual3DS = () => {
    if (!ui) return;
    const u = ui;
    ui = null;
    S.open = false;
    cancelAnimationFrame(u.raf);
    clearTimeout(u.timer);
    u.release();
    window.removeEventListener('keydown', u.onKey, true);
    window.removeEventListener('keyup', u.onKey, true);
    window.removeEventListener('blur', u.onBlur);
    u.resizeObs.disconnect();
    u.offState();
    u.renderer.dispose();
    u.renderer.forceContextLoss();
    u.root.remove();
    pcState.changed('virtual3ds');
};

export const openVirtual3DS = theVm => {
    if (ui) return;
    vm = theVm;
    const runtime = vm.runtime;
    if (!document.getElementById('pb-v3ds-style')) {
        const st = document.createElement('style');
        st.id = 'pb-v3ds-style';
        st.textContent = STYLE;
        document.head.appendChild(st);
    }
    const root = el('div', 'pb-v3ds');
    root.style.height = `${Math.max(360, Math.min(730, window.innerHeight - 80))}px`;
    const head = el('div', 'pb-v3ds-head');
    head.appendChild(el('div', 'pb-v3ds-title', 'Virtual 3DS'));
    const mkBtn = (text, title) => {
        const b = el('button', '', text);
        b.title = title;
        head.appendChild(b);
        return b;
    };
    const btnFlat = mkBtn('Lay flat', 'Put the 3DS back down flat (no tilt)');
    const btnShake = mkBtn('Shake', 'Shake the 3DS ("when 3DS is shaken")');
    const btnValues = mkBtn('Values', 'Show what the 3DS blocks read');
    const btnClose = mkBtn('✕', 'Close the virtual 3DS');
    const view = el('div', 'pb-v3ds-view');
    const canvas = document.createElement('canvas');
    view.appendChild(canvas);
    const hud = el('div', 'pb-v3ds-hud');
    const help = el('div', 'pb-v3ds-help',
        'Click buttons to press them and drag the circle pad, C-stick and 3D slider. Click the bottom screen to touch it. ' +
        'Drag the 3DS to tilt and turn it (the motion blocks feel it). Right-drag to walk around it without moving it, ' +
        'scroll to zoom. Look at the top screen from the side to see the 3D. The keyboard still works too.');
    root.appendChild(head);
    root.appendChild(view);
    root.appendChild(hud);
    root.appendChild(help);
    document.body.appendChild(root);

    // ---- three.js scene
    const renderer = new THREE.WebGLRenderer({canvas, antialias: true, alpha: true, stencil: true});
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    const scene = new THREE.Scene();
    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(renderer), 0.04).texture;
    pmrem.dispose();
    const sun = new THREE.DirectionalLight('#ffffff', 1.4);
    sun.position.set(-600, 1400, 900);
    scene.add(sun);
    scene.add(new THREE.HemisphereLight('#ffffff', '#40424a', 0.5));
    const camera = new THREE.PerspectiveCamera(32, 1, 10, 30000);
    const parts = build();
    const device = parts.device;
    scene.add(device);
    const orbit = {theta: 0, phi: THREE.MathUtils.degToRad(48), r: 1750, target: new THREE.Vector3(0, 70, -150)};
    const placeCamera = () => {
        const o = orbit;
        camera.position.set(
            o.target.x + (o.r * Math.sin(o.phi) * Math.sin(o.theta)),
            o.target.y + (o.r * Math.cos(o.phi)),
            o.target.z + (o.r * Math.sin(o.phi) * Math.cos(o.theta)));
        camera.lookAt(o.target);
    };
    placeCamera();
    const resize = () => {
        const w = view.clientWidth, h = view.clientHeight;
        if (!w || !h) return;
        renderer.setSize(w, h, false);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
    };
    const resizeObs = new ResizeObserver(resize);
    resizeObs.observe(view);
    resize();

    // ---- screen textures
    const tex = {flat: null, layers: [], version: -1};
    const topMeshes = [];
    const overlayTop = el('canvas');
    overlayTop.width = 800; overlayTop.height = 480;
    const overlayBot = el('canvas');
    overlayBot.width = 640; overlayBot.height = 480;
    const overlayTopTex = new THREE.CanvasTexture(overlayTop);
    const overlayBotTex = new THREE.CanvasTexture(overlayBot);
    for (const t of [overlayTopTex, overlayBotTex]) {
        t.colorSpace = THREE.SRGBColorSpace;
        t.minFilter = THREE.LinearMipmapLinearFilter;     // stays clean when seen at a slant
        t.anisotropy = 8;
    }
    parts.topOverlay.material.map = overlayTopTex;
    parts.botOverlay.material.map = overlayBotTex;
    let monitorSig = '';

    const applyScreens = () => {
        const classic = !cap.dual;
        const mirror = !pcState.settings || pcState.settings.classicMirror !== false;
        const fw = cap.w, fh = cap.h;
        if (!tex.flat || tex.flat.image.width !== fw || tex.flat.image.height !== fh) {
            if (tex.flat) tex.flat.dispose();
            tex.flat = dataTex(cap.flat, fw, fh);
            parts.topScreen.material.map = tex.flat;
            parts.botScreen.material.map = tex.flat;
            parts.topScreen.material.needsUpdate = true;
            parts.botScreen.material.needsUpdate = true;
        } else {
            tex.flat.image.data = cap.flat;
            tex.flat.needsUpdate = true;
        }
        const ts = LAYOUT.topScreen;
        if (classic) {
            // the 480 x 360 stage shrunk to 320 x 240 in the middle of the top screen, copied to the touch screen
            parts.topScreen.scale.set(320 / ts.w, 1, 1);
            setUV(parts.topScreen.geometry, 0, 0, 1, 1);
            setUV(parts.botScreen.geometry, 0, 0, 1, 1);
            parts.botScreen.visible = mirror && pcState.backlight[1];
        } else {
            parts.topScreen.scale.set(1, 1, 1);
            setUV(parts.topScreen.geometry, 0, 0.5, 1, 1);
            setUV(parts.botScreen.geometry, 40 / 400, 0, 360 / 400, 0.5);
            parts.botScreen.visible = pcState.backlight[1];
        }
        // 3D layers
        while (topMeshes.length > cap.layers.length) {
            const m = topMeshes.pop();
            parts.layerGroup.remove(m);
            m.material.map.dispose();
            m.material.dispose();
            m.geometry.dispose();
        }
        cap.layers.forEach((layer, i) => {
            let m = topMeshes[i];
            if (!m || m.material.map.image.width !== layer.w || m.material.map.image.height !== layer.rows) {
                if (m) {
                    parts.layerGroup.remove(m);
                    m.material.map.dispose();
                    m.material.dispose();
                    m.geometry.dispose();
                }
                m = new THREE.Mesh(new THREE.PlaneGeometry(ts.w, ts.h), new THREE.MeshBasicMaterial({
                    map: dataTex(layer.data, layer.w, layer.rows), transparent: true, premultipliedAlpha: true,
                    depthTest: false, depthWrite: false, toneMapped: false,
                    stencilWrite: true, stencilRef: 1, stencilFunc: THREE.EqualStencilFunc
                }));
                m.rotation.x = -Math.PI / 2;
                parts.layerGroup.add(m);
                topMeshes[i] = m;
            } else {
                m.material.map.image.data = layer.data;
                m.material.map.needsUpdate = true;
            }
            m.userData.depth = layer.depth;
            m.renderOrder = 20 + i;
        });
    };
    const placeLayers = () => {
        const classic = !cap.dual;
        const on = topMeshes.length > 0 && S.slider > 0;
        parts.topScreen.visible = !on && pcState.backlight[0];
        for (const m of topMeshes) {
            m.visible = on && pcState.backlight[0];
            const z = depthToHeight(m.userData.depth, S.slider);
            const k = (VIEW - z) / VIEW;    // drawn so it lines up with the flat picture when seen straight on
            m.position.set(0, z, 0);
            m.scale.set(k * (classic ? 320 / 400 : 1), k, 1);
            // behind the screen: seen through it, like looking into a box. In front: floats over it (and the lid
            // hides it from behind)
            const out = z > 0.5;
            m.material.stencilFunc = out ? THREE.AlwaysStencilFunc : THREE.EqualStencilFunc;
            m.material.depthTest = out;
        }
        parts.topOverlay.visible = pcState.backlight[0];
        parts.botOverlay.visible = pcState.backlight[1];
    };
    const updateMonitors = () => {
        const classic = !cap.dual;
        let sig = classic ? 'c' : 'd';
        for (const m of runtime._monitorState.valueSeq()) {
            if (!m.get('visible')) continue;
            const v = m.get('value');
            sig += `|${m.get('id')}:${m.get('x')},${m.get('y')},${m.get('mode')},${Array.isArray(v) ? v.join('\u0001') : v}`;
        }
        if (sig === monitorSig) return;
        monitorSig = sig;
        drawMonitors(overlayTop.getContext('2d'), 0, classic);
        drawMonitors(overlayBot.getContext('2d'), 1, classic);
        overlayTopTex.needsUpdate = true;
        overlayBotTex.needsUpdate = true;
    };

    // ---- input state
    const phys = new Set();          // keyboard keys held (Scratch names)
    let pointerBits = 0;
    const testBits = {bits: 0};
    const stick = {cpad: null, cstick: null};       // dragged positions (raw units) or null
    const touch = {down: false, px: 0, py: 0, drag: null};
    const posted = new Map();        // keys the virtual 3DS is holding down in the VM -> next repeat time
    let lastShake = -1;
    let shake = null;                // {t0}
    let flatAnim = null;             // {from, t0}
    let spin = null;                 // test hook: {axis, dps, until}
    const qPrev = device.quaternion.clone();
    const gyroSmooth = new THREE.Vector3();

    const postKey = (key, isDown) => {
        runtime.ioDevices.keyboard.postData({key: scratchKeyToJs(key), isDown});
    };
    const releaseKeys = () => {
        for (const k of posted.keys()) postKey(k, false);
        posted.clear();
    };
    const stageCanvas = () => vm.renderer && vm.renderer.canvas;
    const postMouse = (sx, sy, isDown, wasDragged) => {
        const c = stageCanvas();
        const cw = (c && c.clientWidth) || runtime.stageWidth, ch = (c && c.clientHeight) || runtime.stageHeight;
        const data = {
            x: Math.min(cw - 0.01, Math.max(0.01, ((sx / runtime.stageWidth) + 0.5) * cw)),
            y: Math.min(ch - 0.01, Math.max(0.01, (0.5 - (sy / runtime.stageHeight)) * ch)),
            canvasWidth: cw, canvasHeight: ch
        };
        if (typeof isDown === 'boolean') {
            data.isDown = isDown;
            data.wasDragged = !!wasDragged;
        }
        runtime.ioDevices.mouse.postData(data);
        return data;
    };
    // touch point (3DS pixels) -> stage, the way the player maps it
    const touchToStage = (px, py) => (cap.dual ? [px - 160, -py] : [(px - 160) * 1.5, (120 - py) * 1.5]);
    const touchSet = (px, py, down) => {
        px = Math.max(0, Math.min(319, Math.round(px)));
        py = Math.max(0, Math.min(239, Math.round(py)));
        const [sx, sy] = touchToStage(px, py);
        if (down && !touch.down) {
            touch.down = true;
            touch.px = px; touch.py = py;
            const data = postMouse(sx, sy, true, false);
            // draggable sprites follow the stylus, as on the 3DS
            const id = vm.renderer ? vm.renderer.pick(data.x, data.y) : -1;
            const t = runtime.targets.find(x => x.drawableID === id && !x.isStage);
            touch.drag = t && t.draggable ? {t, dx: t.x - sx, dy: t.y - sy, x0: sx, y0: sy, moved: false} : null;
        } else if (down) {
            touch.px = px; touch.py = py;
            postMouse(sx, sy);
            const d = touch.drag;
            if (d) {
                if (!d.moved && Math.abs(sx - d.x0) + Math.abs(sy - d.y0) > 3) {
                    d.moved = true;
                    d.t.goToFront();
                }
                if (d.moved) d.t.setXY(sx + d.dx, sy + d.dy, true);
            }
        } else if (touch.down) {
            touch.down = false;
            postMouse(sx, sy, false, touch.drag ? touch.drag.moved : false);
            touch.drag = null;
        }
        S.touch.down = touch.down;
        S.touch.px = touch.down ? touch.px : 0;
        S.touch.py = touch.down ? touch.py : 0;
    };

    // keyboard (the editor's PC keys) -> buttons and sticks
    const physButtons = () => {
        let bits = 0;
        for (const [name, keys] of Object.entries(PC_KEYS)) {
            if (['up', 'down', 'left', 'right'].includes(name) || name.startsWith('circle pad') || name.startsWith('C-stick')) continue;
            if (keys.some(k => phys.has(k))) bits |= buttonMask(name);
        }
        return bits >>> 0;
    };
    const keyStick = (up, down, left, right) => ({
        x: (phys.has(right) ? STICK_MAX : 0) - (phys.has(left) ? STICK_MAX : 0),
        y: (phys.has(up) ? STICK_MAX : 0) - (phys.has(down) ? STICK_MAX : 0)
    });
    const stickBits = (v, prefix) => {
        let b = 0;
        if (v.x > STICK_KEY) b |= BITS[`${prefix}_RIGHT`];
        if (v.x < -STICK_KEY) b |= BITS[`${prefix}_LEFT`];
        if (v.y > STICK_KEY) b |= BITS[`${prefix}_UP`];
        if (v.y < -STICK_KEY) b |= BITS[`${prefix}_DOWN`];
        return b >>> 0;
    };
    const onKey = e => {
        if (isTyping(e.target)) return;
        const k = jsKeyToScratch(e.key);
        if (!k) return;
        if (e.type === 'keydown') phys.add(k);
        else phys.delete(k);
    };
    const onBlur = () => phys.clear();
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('keyup', onKey, true);
    window.addEventListener('blur', onBlur);

    // ---- pointer
    const ray = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    const setRay = e => {
        const r = canvas.getBoundingClientRect();
        ndc.set((((e.clientX - r.left) / r.width) * 2) - 1, -((((e.clientY - r.top) / r.height) * 2) - 1));
        ray.setFromCamera(ndc, camera);
    };
    // the round sticks: a disc at the top of each (a ray right through the centre of a cylinder's cap can slip
    // between its triangles)
    const stickDisc = (obj, radius) => {
        const pt = planeHit(obj, 5);
        if (!pt) return null;
        const l = obj.worldToLocal(pt.clone());
        return Math.hypot(l.x, l.z) <= radius ? {obj, point: pt, distance: pt.distanceTo(ray.ray.origin)} : null;
    };
    const pickAt = e => {
        setRay(e);
        const hits = ray.intersectObjects(parts.hits.concat(parts.bodies), true);
        const disc = stickDisc(parts.pad, LAYOUT.cpad.r + 2) || stickDisc(parts.nub, 13);
        if (disc && (!hits.length || hits[0].distance > disc.distance - 3)) return disc;
        for (const h of hits) {
            let o = h.object;
            while (o && !o.userData.kind && o !== device) o = o.parent;
            if (o && o.userData.kind) return {obj: o, point: h.point};
            if (parts.bodies.includes(h.object)) return null;
        }
        return null;
    };
    const planeHit = (obj, localY) => {
        const n = new THREE.Vector3(0, 1, 0).transformDirection(obj.matrixWorld);
        const p = obj.localToWorld(new THREE.Vector3(0, localY, 0));
        const out = new THREE.Vector3();
        return ray.ray.intersectPlane(new THREE.Plane().setFromNormalAndCoplanarPoint(n, p), out) ? out : null;
    };
    let drag = null;
    const sliderFromPoint = pt => {
        const local = parts.lidPivot.worldToLocal(pt.clone());
        const sl = LAYOUT.slider;
        S.slider = Math.max(0, Math.min(1, (local.z - sl.z0) / (sl.z1 - sl.z0)));
        if (S.slider < 0.03) S.slider = 0;
    };
    const touchFromPoint = pt => {
        const local = parts.botScreen.worldToLocal(pt.clone());
        return [local.x + 160, 120 - local.y];
    };
    canvas.addEventListener('contextmenu', e => e.preventDefault());
    canvas.addEventListener('pointerdown', e => {
        try {
            canvas.setPointerCapture(e.pointerId);
        } catch (err) { /* synthetic pointer */ }
        const orbitDrag = e.button === 2 || e.button === 1 || e.shiftKey;
        const hit = orbitDrag ? null : pickAt(e);
        drag = {x: e.clientX, y: e.clientY, mode: orbitDrag ? 'orbit' : 'rotate'};
        if (!hit) return;
        const o = hit.obj, kind = o.userData.kind;
        if (kind === 'button') {
            drag = {mode: 'button', bits: o.userData.bits};
            pointerBits = (pointerBits | o.userData.bits) >>> 0;
        } else if (kind === 'home') {
            drag = {mode: 'home', obj: o};
        } else if (kind === 'stick') {
            const pt = planeHit(device, 0);
            drag = {mode: 'stick', which: o.userData.stick, reach: o.userData.reach, start: pt ? device.worldToLocal(pt) : null};
            stick[drag.which] = {x: 0, y: 0};
        } else if (kind === 'touch') {
            drag = {mode: 'touch'};
            const [px, py] = touchFromPoint(hit.point);
            touchSet(px, py, true);
        } else if (kind === 'slider') {
            drag = {mode: 'slider'};
            const pt = planeHit(parts.lidPivot, 0);
            if (pt) sliderFromPoint(pt);
        }
    });
    canvas.addEventListener('pointermove', e => {
        if (!drag) return;
        if (drag.mode === 'rotate' || drag.mode === 'orbit') {
            const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
            drag.x = e.clientX;
            drag.y = e.clientY;
            if (drag.mode === 'orbit') {
                orbit.theta -= dx * 0.008;
                orbit.phi = Math.max(0.12, Math.min(Math.PI - 0.12, orbit.phi - (dy * 0.008)));
                placeCamera();
            } else {
                // turn the 3DS about the camera's up and right axes (a trackball)
                flatAnim = null;
                const up = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion);
                const right = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
                const q = new THREE.Quaternion().setFromAxisAngle(up, dx * 0.009)
                    .multiply(new THREE.Quaternion().setFromAxisAngle(right, dy * 0.009));
                device.quaternion.premultiply(q).normalize();
            }
            return;
        }
        setRay(e);
        if (drag.mode === 'stick' && drag.start) {
            const pt = planeHit(device, 0);
            if (!pt) return;
            const l = device.worldToLocal(pt);
            let x = ((l.x - drag.start.x) / drag.reach) * STICK_MAX;
            let y = (-(l.z - drag.start.z) / drag.reach) * STICK_MAX;
            const len = Math.hypot(x, y);
            if (len > STICK_MAX) {
                x *= STICK_MAX / len;
                y *= STICK_MAX / len;
            }
            stick[drag.which] = {x: Math.round(x), y: Math.round(y)};
        } else if (drag.mode === 'touch') {
            const pt = planeHit(parts.botScreen.parent, 0.9);
            if (pt) {
                const [px, py] = touchFromPoint(pt);
                touchSet(px, py, true);
            }
        } else if (drag.mode === 'slider') {
            const pt = planeHit(parts.lidPivot, 0);
            if (pt) sliderFromPoint(pt);
        }
    });
    const endDrag = () => {
        if (!drag) return;
        if (drag.mode === 'button') pointerBits = (pointerBits & ~drag.bits) >>> 0;
        if (drag.mode === 'stick') stick[drag.which] = null;
        if (drag.mode === 'touch') touchSet(touch.px, touch.py, false);
        if (drag.mode === 'home') {
            hud.style.display = '';
            hud.textContent = 'HOME: on the 3DS this opens the HOME Menu (the game waits until you come back).';
            hudHold = performance.now() + 2500;
        }
        drag = null;
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('wheel', e => {
        e.preventDefault();
        orbit.r = Math.max(500, Math.min(5000, orbit.r * Math.exp(e.deltaY * 0.0012)));
        placeCamera();
    }, {passive: false});

    // ---- window controls
    let hudOn = true;
    let hudHold = 0;
    btnValues.classList.add('pb-on');
    btnValues.onclick = () => {
        hudOn = !hudOn;
        btnValues.classList.toggle('pb-on', hudOn);
        btnValues.blur();
    };
    btnFlat.onclick = () => {
        flatAnim = {from: device.quaternion.clone(), t0: performance.now()};
        btnFlat.blur();
    };
    btnShake.onclick = () => {
        shake = {t0: performance.now()};
        btnShake.blur();
    };
    btnClose.onclick = () => closeVirtual3DS();
    head.addEventListener('pointerdown', e => {
        if (e.target.tagName === 'BUTTON') return;
        const r = root.getBoundingClientRect();
        const ox = e.clientX - r.left, oy = e.clientY - r.top;
        const move = ev => {
            root.style.left = `${Math.max(0, Math.min(window.innerWidth - 80, ev.clientX - ox))}px`;
            root.style.top = `${Math.max(0, Math.min(window.innerHeight - 40, ev.clientY - oy))}px`;
            root.style.right = 'auto';
        };
        const up = () => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
    });

    // ---- every frame
    const ext = () => runtime.ext_n3ds;
    let lastT = performance.now();
    let lastHud = 0;
    let lastSlider = S.slider;
    const shakeAccel = new THREE.Vector3();
    // animation frames stop while the page is hidden (minimised, or the hidden self-test window): a timer runs the
    // frame when no animation frame came, so the console's sensors and keys keep going
    const schedule = () => {
        ui.raf = requestAnimationFrame(tick);
        ui.timer = setTimeout(() => tick(performance.now()), document.hidden ? 33 : 50);
    };
    const tick = now => {
        if (!ui) return;
        cancelAnimationFrame(ui.raf);
        clearTimeout(ui.timer);
        schedule();
        const dt = Math.max(0.001, Math.min(0.1, (now - lastT) / 1000));
        lastT = now;

        // motion: lay-flat animation, test spin, shake
        if (flatAnim) {
            const t = Math.min(1, (now - flatAnim.t0) / 450);
            const e = t * t * (3 - (2 * t));
            device.quaternion.copy(flatAnim.from).slerp(new THREE.Quaternion(), e);
            if (t >= 1) flatAnim = null;
        }
        if (spin) {
            if (now >= spin.until) spin = null;
            else device.quaternion.multiply(new THREE.Quaternion().setFromAxisAngle(spin.axis, THREE.MathUtils.degToRad(spin.dps) * dt));
        }
        shakeAccel.set(0, 0, 0);
        device.position.set(0, 0, 0);
        if (shake) {
            const t = (now - shake.t0) / 1000;
            if (t > 0.7) shake = null;
            else {
                // side to side: x = A sin(wt); the accelerometer feels -A w^2 sin(wt) (in g). A slow frame rate
                // could step over the peaks, so each frame feels the strongest moment since the last one.
                const w = 2 * Math.PI * 7, amp = tt => 58 * Math.max(0, 1 - (tt / 0.7));
                device.position.x = amp(t) * Math.sin(w * t);
                let best = 0;
                for (let k = 0; k < 8; k++) {
                    const tt = Math.max(0, t - (dt * k / 8));
                    const a = -(amp(tt) * PX_MM / 1000) * w * w * Math.sin(w * tt) / 9.81;
                    if (Math.abs(a) > Math.abs(best)) best = a;
                }
                shakeAccel.set(best, 0, 0);
            }
        }
        // the sensors, in the 3DS's own frame
        const inv = device.quaternion.clone().invert();
        const gravity = new THREE.Vector3(0, -1, 0).applyQuaternion(inv);
        const lin = shakeAccel.clone().applyQuaternion(inv);
        const reading = gravity.sub(lin);
        S.accel.x = reading.x; S.accel.y = reading.y; S.accel.z = reading.z;
        const dq = qPrev.clone().invert().multiply(device.quaternion);
        if (dq.w < 0) dq.set(-dq.x, -dq.y, -dq.z, -dq.w);
        const angle = 2 * Math.acos(Math.min(1, dq.w));
        const s = Math.sqrt(Math.max(0, 1 - (dq.w * dq.w)));
        const rate = new THREE.Vector3();
        if (s > 1e-6) rate.set(dq.x / s, dq.y / s, dq.z / s).multiplyScalar(THREE.MathUtils.radToDeg(angle) / dt);
        gyroSmooth.lerp(rate, 0.6);
        if (gyroSmooth.lengthSq() < 0.01) gyroSmooth.set(0, 0, 0);
        S.gyro.x = gyroSmooth.x; S.gyro.y = gyroSmooth.y; S.gyro.z = gyroSmooth.z;
        qPrev.copy(device.quaternion);
        const mag = reading.length();
        if (Math.abs(mag - 1) > 0.9 && (now - lastShake) > 600) {
            lastShake = now;
            runtime.startHats('n3ds_whenShaken');
        }

        // buttons and sticks
        const cpad = stick.cpad || keyStick('w', 's', 'a', 'd');
        const cst = stick.cstick || keyStick('i', 'k', 'j', 'l');
        S.cpad.x = cpad.x; S.cpad.y = cpad.y;
        S.cstick.x = cst.x; S.cstick.y = cst.y;
        S.bits = (pointerBits | testBits.bits | physButtons() | stickBits(cpad, 'CPAD') | stickBits(cst, 'CSTICK') |
            (touch.down ? BITS.TOUCH : 0)) >>> 0;
        // the project's key map turns buttons into "key pressed", like on the console
        const want = new Set();
        const buttonsOnly = (S.bits & ~BITS.TOUCH) >>> 0;
        if (buttonsOnly) for (const [key, mask] of keymapMasks(pcState.settings)) if (hasBits(buttonsOnly, mask)) want.add(key);
        for (const k of [...posted.keys()]) {
            if (!want.has(k)) {
                postKey(k, false);
                posted.delete(k);
            }
        }
        for (const k of want) {
            if (!posted.has(k)) {
                postKey(k, true);
                posted.set(k, now + 500);
            } else if (now >= posted.get(k)) {
                postKey(k, true);              // held: repeats like the 3DS player (after 0.5 s, 30 a second)
                posted.set(k, now + (1000 / 30));
            }
        }

        // what the console shows
        for (const b of parts.buttons) {
            const down = hasBits(S.bits, b.userData.bits);
            b.position.y = b.userData.rest - (down ? (b.userData.shoulder ? 4 : 4.5) : 0);
        }
        const dpBits = S.bits;
        parts.cross.rotation.set(
            (hasBits(dpBits, BITS.DDOWN) ? 0.09 : 0) - (hasBits(dpBits, BITS.DUP) ? 0.09 : 0), 0,
            (hasBits(dpBits, BITS.DLEFT) ? 0.09 : 0) - (hasBits(dpBits, BITS.DRIGHT) ? 0.09 : 0));
        parts.home.position.y = 1.5 - (drag && drag.mode === 'home' ? 4 : 0);
        const cp = LAYOUT.cpad, cs = LAYOUT.cstick;
        parts.pad.position.set(cp.x + ((cpad.x / STICK_MAX) * 12), 4, cp.z - ((cpad.y / STICK_MAX) * 12));
        parts.nub.position.set(cs.x, 4, cs.z);
        parts.nub.rotation.set(-(cst.y / STICK_MAX) * 0.35, 0, -(cst.x / STICK_MAX) * 0.35);
        const sl = LAYOUT.slider;
        parts.knob.position.z = sl.z0 + ((sl.z1 - sl.z0) * S.slider);
        parts.led.material.color.set(S.slider > 0 ? '#5ff08a' : '#333');
        if ((S.slider > 0) !== (lastSlider > 0) && vm.renderer) vm.renderer.dirty = true;   // layers needed (or not)
        lastSlider = S.slider;
        if (cap.version !== tex.version && cap.flat) {
            tex.version = cap.version;
            applyScreens();
        }
        placeLayers();
        updateMonitors();
        if (now - lastHud > 120 && now > hudHold) {
            lastHud = now;
            hud.style.display = hudOn ? '' : 'none';
            const x = ext();
            if (hudOn && x) {
                const pressed = Object.keys(PC_KEYS).filter(n => !['up', 'down', 'left', 'right'].includes(n) &&
                    hasBits(S.bits, buttonMask(n)));
                hud.textContent =
                    `tilt  left/right ${x.tilt({DIR: 'left/right'})}°  forward/back ${x.tilt({DIR: 'forward/back'})}°    ` +
                    `accelerometer  ${x.accel({AXIS: 'x'})}, ${x.accel({AXIS: 'y'})}, ${x.accel({AXIS: 'z'})}\n` +
                    `gyro  pitch ${x.gyro({AXIS: 'pitch'})}  roll ${x.gyro({AXIS: 'roll'})}  yaw ${x.gyro({AXIS: 'yaw'})}    ` +
                    `circle pad ${x.circlePad({AXIS: 'x'})}, ${x.circlePad({AXIS: 'y'})}   C-stick ${x.cStick({AXIS: 'x'})}, ${x.cStick({AXIS: 'y'})}\n` +
                    `3D slider ${x.slider3D()}   touch ${x.isTouching() ? `${x.touchX()}, ${x.touchY()}` : '-'}   ` +
                    `buttons ${pressed.join(' ') || '-'}`;
            }
        }
        renderer.render(scene, camera);
    };

    const release = () => {
        pointerBits = 0;
        testBits.bits = 0;
        stick.cpad = null;
        stick.cstick = null;
        if (touch.down) touchSet(touch.px, touch.py, false);
        releaseKeys();
        S.bits = 0;
    };
    const offState = pcState.listen(what => {
        if ((what === 'backlight' || what === 'stage' || what === 'settings' || what === 'project') && vm.renderer) {
            vm.renderer.dirty = true;
            monitorSig = '';
        }
    });
    ui = {root, renderer, raf: 0, timer: 0, release, onKey, onBlur, resizeObs, offState};
    S.open = true;
    S.bits = 0;
    hookRenderer(vm.renderer);
    cap.version = 0;
    if (vm.renderer) vm.renderer.dirty = true;
    schedule();
    pcState.changed('virtual3ds');

    // hooks for the self-test (and handy in the developer console)
    pcState.v3ds = {
        press (name, down) {
            const m = buttonMask(name);
            testBits.bits = down ? (testBits.bits | m) >>> 0 : (testBits.bits & ~m) >>> 0;
        },
        stick (which, x, y) {
            stick[which] = x === null ? null : {x, y};
        },
        touch (px, py, down) {
            touchSet(px, py, down);
        },
        slider (v) {
            S.slider = v;
        },
        tilt (lr, fb) {
            // right side down = turning about z (towards you) clockwise; near edge down = about x
            flatAnim = null;
            device.quaternion.setFromEuler(new THREE.Euler(THREE.MathUtils.degToRad(fb), 0, THREE.MathUtils.degToRad(-lr), 'XYZ'));
            qPrev.copy(device.quaternion);
            gyroSmooth.set(0, 0, 0);
        },
        spin (axis, dps, ms) {
            const a = {x: new THREE.Vector3(1, 0, 0), y: new THREE.Vector3(0, 1, 0), z: new THREE.Vector3(0, 0, 1)}[axis];
            spin = {axis: a, dps, until: performance.now() + ms};
        },
        shake () {
            shake = {t0: performance.now()};
        },
        flat () {
            device.quaternion.identity();
            qPrev.identity();
            gyroSmooth.set(0, 0, 0);
        },
        view (thetaDeg, phiDeg, r) {
            orbit.theta = THREE.MathUtils.degToRad(thetaDeg);
            orbit.phi = THREE.MathUtils.degToRad(phiDeg);
            if (r) orbit.r = r;
            placeCamera();
        },
        // where a part is on screen (client pixels): A, B, ..., cpad, cstick, touch (+ px, py), slider
        where (name, px, py) {
            let p;
            if (name === 'touch') p = parts.botScreen.localToWorld(new THREE.Vector3((px || 160) - 160, 120 - (py || 120), 0));
            else if (name === 'cpad') p = parts.pad.localToWorld(new THREE.Vector3(0, 5, 0));
            else if (name === 'cstick') p = parts.nub.localToWorld(new THREE.Vector3(0, 5, 0));
            else if (name === 'slider') p = parts.knob.localToWorld(new THREE.Vector3(0, 5, 0));
            else {
                const b = parts.buttons.find(x => x.userData.label === name);
                if (!b) return null;
                p = b.localToWorld(new THREE.Vector3(0, 6, 0));
            }
            p.project(camera);
            const rc = canvas.getBoundingClientRect();
            return {x: rc.left + (((p.x + 1) / 2) * rc.width), y: rc.top + (((1 - p.y) / 2) * rc.height)};
        },
        pick (x, y) {
            setRay({clientX: x, clientY: y});
            return ray.intersectObjects(parts.hits.concat(parts.bodies), true).slice(0, 5)
                .map(h => `${h.object.userData.kind || h.object.userData.label || h.object.geometry.type}@${h.distance.toFixed(0)}(${h.point.x.toFixed(0)},${h.point.y.toFixed(0)},${h.point.z.toFixed(0)})`);
        },
        state () {
            return {sim: JSON.parse(JSON.stringify(S)), layers: cap.layers.map(l => l.depth), captures: cap.version,
                posted: [...posted.keys()], drag: drag && {mode: drag.mode, start: !!drag.start}, stick: Object.assign({}, stick), screens: {flat: !!cap.flat, w: cap.w, h: cap.h}};
        }
    };
};

export const toggleVirtual3DS = theVm => (ui ? closeVirtual3DS() : openVirtual3DS(theVm));
