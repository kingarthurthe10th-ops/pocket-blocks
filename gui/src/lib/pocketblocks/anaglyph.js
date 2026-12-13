// Red/cyan 3D preview of sprite depth on the editor stage, matching how the 3DS shifts each eye:
// shift = depth x slider x 0.5 pixels, positive depth pops out of the screen (left eye shifted right).
import {pcState} from './state';

export const depthOf = target => {
    const s = target.extensionStorage && target.extensionStorage.n3ds;
    if (s && typeof s.depth === 'number') return s.depth;
    if (!target.isOriginal && target.sprite && target.sprite.clones[0]) {
        const o = target.sprite.clones[0].extensionStorage;
        if (o && o.n3ds && typeof o.n3ds.depth === 'number') return o.n3ds.depth;
    }
    return 0;
};

// The touch screen copy of a normal Scratch project (classic-screens.jsx): a copy of each new stage picture.
// It has to be taken right after drawing, before the browser clears the WebGL canvas.
const copyToMirror = source => {
    const m = pcState.mirrorCanvas;
    if (!m || !m.isConnected) return;
    if (m.width !== source.width || m.height !== source.height) {
        m.width = source.width;
        m.height = source.height;
    }
    const ctx = m.getContext('2d');
    if (ctx) ctx.drawImage(source, 0, 0);
};

export const installAnaglyph = (vm, renderer) => {
    if (!renderer || renderer.pbAnaglyph) return;
    renderer.pbAnaglyph = true;
    const original = renderer.draw;
    renderer.draw = function () {
        if (!pcState.anaglyph || this._snapshotCallbacks.length > 0) {
            const drawing = this.dirty;
            const r = original.call(this);
            if (drawing) copyToMirror(this.canvas);
            return r;
        }
        if (!this.dirty) return;
        // the touch screen has no 3D: copy a normal picture first, then draw the red/cyan one over it
        if (pcState.mirrorCanvas) {
            original.call(this);
            copyToMirror(this.canvas);
            this.dirty = true;
        }
        this.dirty = false;
        this._doExitDrawRegion();
        const gl = this._gl;
        const shifted = [];
        for (const t of vm.runtime.targets) {
            if (t.isStage || typeof t.drawableID !== 'number') continue;
            const d = depthOf(t);
            const dr = this._allDrawables[t.drawableID];
            if (d && dr) shifted.push([dr, d * 0.5, dr._position[0]]);
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, gl.canvas.width, gl.canvas.height);
        gl.colorMask(true, true, true, true);
        const bg = this._backgroundColor4f;
        gl.clearColor(bg[0], bg[1], bg[2], bg[3]);
        gl.clear(gl.COLOR_BUFFER_BIT);
        for (const eye of [1, -1]) {
            gl.colorMask(eye > 0, eye < 0, eye < 0, true);
            for (const [dr, s, x] of shifted) {
                dr._position[0] = x + (eye * s);
                dr.setTransformDirty();
            }
            this._drawThese(this._drawList, 'default', this._projection, {
                framebufferWidth: gl.canvas.width,
                framebufferHeight: gl.canvas.height
            });
        }
        for (const [dr, , x] of shifted) {
            dr._position[0] = x;
            dr.setTransformDirty();
        }
        gl.colorMask(true, true, true, true);
    };
    pcState.listen(what => {
        if (what === 'depth' || what === 'anaglyph') renderer.dirty = true;
    });
};
