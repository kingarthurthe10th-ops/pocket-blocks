// Hooks Pocket Blocks into the editor's VM: the 3DS and Network block categories, the 3D preview,
// and the two-screen stage size.
import N3DSBlocks from './n3ds-extension';
import NetBlocks from './net-extension';
import {installAnaglyph} from './anaglyph';
import './pen-layers';
import {pcState, readSettings, DUAL_W, DUAL_H} from './state';

const ensureExtensions = vm => {
    for (const id of ['n3ds', 'net']) {
        if (!vm.extensionManager.isExtensionLoaded(id)) vm.extensionManager.loadExtensionIdSync(id);
    }
};

export const installPocketBlocks = vm => {
    if (vm.pbInstalled) return;
    vm.pbInstalled = true;
    pcState.vm = vm;
    vm.extensionManager.addBuiltinExtension('n3ds', N3DSBlocks);
    vm.extensionManager.addBuiltinExtension('net', NetBlocks);

    // A project without a stage size of its own is a normal Scratch project: 480 x 360 ("classic" on the 3DS).
    // TurboWarp keeps the previous size otherwise, so reset it before every load.
    // Scratch moves monitors whenever the stage size changes; while loading, positions must stay as saved.
    const runtime = vm.runtime;
    const realSetStageSize = runtime.setStageSize.bind(runtime);
    const setSizeKeepMonitors = (w, h) => {
        const monitors = runtime._monitorState;
        runtime._monitorState = {size: 0};   // setStageSize only shifts monitors when there are some
        try {
            realSetStageSize(w, h);
        } finally {
            runtime._monitorState = monitors;
        }
    };
    const load = vm.loadProject.bind(vm);
    vm.loadProject = function (input) {
        setSizeKeepMonitors(480, 360);
        runtime.setStageSize = setSizeKeepMonitors;
        const done = () => {
            runtime.setStageSize = realSetStageSize;
        };
        return load(input).then(r => {
            done();
            try {
                ensureExtensions(vm);
                pcState.settings = readSettings(vm);
                pcState.changed('project');
            } catch (e) {
                console.error('Pocket Blocks setup after load failed', e);
            }
            return r;
        }, e => {
            done();
            throw e;
        });
    };
    if (typeof window !== 'undefined') window.__pocketblocks = pcState;

    const attach = vm.attachRenderer.bind(vm);
    vm.attachRenderer = function (renderer) {
        attach(renderer);
        installAnaglyph(vm, renderer);
    };
};

// Switching moves sprites by 120 so a classic scene lands on the top screen (and comes back when switched off).
export const setTwoScreens = (vm, on) => {
    const rt = vm.runtime;
    const shift = on ? 120 : -120;
    const W = on ? DUAL_W : 480, H = on ? DUAL_H : 360;
    // Scratch shifts monitors by half the size change, and the editor redraws them during the resize,
    // so place them first: after Scratch's shift every monitor ends up inside the new stage.
    const dx = (W - rt.stageWidth) / 2, dy = (H - rt.stageHeight) / 2;
    for (const m of rt._monitorState.valueSeq()) {
        const w = m.get('width') || 100, h = m.get('height') || 30;
        const y = Math.max(0, Math.min((m.get('y') || 0) + dy, H - h));
        // the touch screen is only 320 wide (stage x 40..360)
        const lo = on && y >= 240 ? 40 : 0, hi = on && y >= 240 ? 360 : W;
        const x = Math.max(lo, Math.min((m.get('x') || 0) + dx, hi - w));
        rt.requestUpdateMonitor({id: m.get('id'), x: x - dx, y: y - dy});
    }
    vm.setStageSize(W, H);
    for (const t of rt.targets) {
        if (t.isStage || !t.isOriginal) continue;
        t.setXY(t.x, t.y + shift, true);
    }
    vm.runtime.requestRedraw();
    vm.emitTargetsUpdate(false);
    vm.runtime.storeProjectOptions();
    pcState.changed('stage');
};

export {pcState};
