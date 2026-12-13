// A second pen layer ("top" pen layer) added to the Pen extension.
// The normal pen layer stays behind every sprite, as in Scratch. The top pen layer sits among the sprites
// and moves like one: to the front or back, or forward/backward some layers (sprites count it as a layer
// too). Each sprite chooses which layer its pen draws and stamps on with "draw on [top/normal] pen layer".
// Clicks pass through it to the sprites below, like the normal pen layer.
// The 3DS player does the same (runtime/source/render.c top pen layer, vm.c g_topPenAt).
import PenBlocks from 'scratch-vm/src/extensions/scratch3_pen/index.js';

const KEY = 'pocketblocks.penLayer';
const SPRITE_LAYER = 'sprite';
const proto = PenBlocks.prototype;

if (!proto._pbLayers) {
    proto._pbLayers = true;

    // the top layer, made the first time something uses it (at the front, like a new sprite)
    proto._pbTop = function () {
        const renderer = this.runtime.renderer;
        if (!renderer) return null;
        if (!this._pbTopLayer) {
            const skin = renderer.createPenSkin();
            const drawable = renderer.createDrawable(SPRITE_LAYER);
            renderer.markDrawableAsNoninteractive(drawable);
            renderer.updateDrawableSkinId(drawable, skin);
            this._pbTopLayer = {skin, drawable};
        }
        return this._pbTopLayer;
    };

    // pen drawing finds its layer through _getPenLayerID; while a sprite draws, use the layer it chose
    const getLayer = proto._getPenLayerID;
    proto._getPenLayerID = function () {
        const t = this._pbTarget;
        if (t && t._customState[KEY] === 'top') {
            const top = this._pbTop();
            if (top) return top.skin;
        }
        return getLayer.call(this);
    };
    // the drawing entry points (the TurboWarp compiler calls the _ versions directly)
    for (const name of ['_stamp', '_penDown', '_onTargetMoved']) {
        const f = proto[name];
        proto[name] = function (target, ...rest) {
            const before = this._pbTarget;
            this._pbTarget = target;
            try {
                return f.call(this, target, ...rest);
            } finally {
                this._pbTarget = before;
            }
        };
    }
    // erase all clears both layers
    const clearAll = proto.clear;
    proto.clear = function () {
        clearAll.call(this);
        this._pbClearTop();
    };
    proto._pbClearTop = function () {
        if (this._pbTopLayer && this.runtime.renderer) {
            this.runtime.renderer.penClear(this._pbTopLayer.skin);
            this.runtime.requestRedraw();
        }
    };

    const getInfo = proto.getInfo;
    proto.getInfo = function () {
        const info = getInfo.call(this);
        if (!this._pbHooked) {
            this._pbHooked = true;
            // clones draw on the same layer as their parent
            this.runtime.on('targetWasCreated', (clone, parent) => {
                if (parent && parent._customState[KEY]) clone.setCustomState(KEY, parent._customState[KEY]);
            });
            // a new or reloaded project starts with the top layer back at the front
            this.runtime.on('RUNTIME_DISPOSED', () => {
                if (this._pbTopLayer && this.runtime.renderer) {
                    this.runtime.renderer.setDrawableOrder(this._pbTopLayer.drawable, Infinity, SPRITE_LAYER);
                }
            });
        }
        info.blocks.push('---',
            {
                opcode: 'drawOnLayer',
                blockType: 'command',
                text: 'draw on [LAYER] pen layer',
                arguments: {LAYER: {type: 'string', menu: 'pbPenLayer', defaultValue: 'top'}},
                filter: ['sprite']
            },
            {
                opcode: 'clearLayer',
                blockType: 'command',
                text: 'erase [LAYER] pen layer',
                arguments: {LAYER: {type: 'string', menu: 'pbPenLayer', defaultValue: 'top'}}
            },
            {
                opcode: 'topLayerFrontBack',
                blockType: 'command',
                text: 'move top pen layer to [FRONT_BACK]',
                arguments: {FRONT_BACK: {type: 'string', menu: 'pbFrontBack', defaultValue: 'front'}}
            },
            {
                opcode: 'topLayerForwardBackward',
                blockType: 'command',
                text: 'move top pen layer [FORWARD_BACKWARD] [NUM] layers',
                arguments: {
                    FORWARD_BACKWARD: {type: 'string', menu: 'pbForwardBackward', defaultValue: 'forward'},
                    NUM: {type: 'number', defaultValue: 1}
                }
            }
        );
        info.menus.pbPenLayer = {acceptReporters: false, items: [{text: 'top', value: 'top'}, {text: 'normal', value: 'normal'}]};
        info.menus.pbFrontBack = {acceptReporters: false, items: [{text: 'front', value: 'front'}, {text: 'back', value: 'back'}]};
        info.menus.pbForwardBackward = {acceptReporters: false,
            items: [{text: 'forward', value: 'forward'}, {text: 'backward', value: 'backward'}]};
        return info;
    };

    proto.drawOnLayer = function (args, util) {
        if (util.target.isStage) return;
        util.target.setCustomState(KEY, args.LAYER === 'top' ? 'top' : null);
    };
    proto.clearLayer = function (args) {
        if (args.LAYER === 'top') this._pbClearTop();
        else {
            const skin = this._getPenLayerID();
            if (skin >= 0) {
                this.runtime.renderer.penClear(skin);
                this.runtime.requestRedraw();
            }
        }
    };
    proto.topLayerFrontBack = function (args) {
        const top = this._pbTop();
        if (!top) return;
        this.runtime.renderer.setDrawableOrder(top.drawable, args.FRONT_BACK === 'back' ? -Infinity : Infinity,
            SPRITE_LAYER, false);
        this.runtime.requestRedraw();
    };
    proto.topLayerForwardBackward = function (args) {
        const top = this._pbTop();
        if (!top) return;
        const n = Math.trunc(Number(args.NUM) || 0);
        this.runtime.renderer.setDrawableOrder(top.drawable, args.FORWARD_BACKWARD === 'backward' ? -n : n,
            SPRITE_LAYER, true);
        this.runtime.requestRedraw();
    };
}

export const topPenLayer = vm => {
    const pen = vm && vm.runtime.ext_pen;
    return pen && pen._pbTopLayer ? pen._pbTopLayer : null;
};
