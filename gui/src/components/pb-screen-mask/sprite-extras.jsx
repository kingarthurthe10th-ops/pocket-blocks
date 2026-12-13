// Extra row in the sprite info panel: which 3DS screen the sprite is on, and its 3D depth.
import React from 'react';
import {pcState, isDualStage} from '../../lib/pocketblocks/state';
import {depthOf} from '../../lib/pocketblocks/anaglyph';

const rowStyle = {display: 'flex', alignItems: 'center', gap: '0.6rem', marginTop: '0.5rem', flexWrap: 'wrap',
    fontSize: '0.75rem', color: 'hsla(225, 15%, 40%, 1)'};
const btn = on => ({padding: '0.2rem 0.6rem', border: '1px solid hsla(0, 0%, 0%, 0.15)', cursor: 'pointer',
    background: on ? '#e5383b' : 'white', color: on ? 'white' : 'hsla(225, 15%, 40%, 1)', fontWeight: on ? 'bold' : 'normal'});

class SpriteExtras extends React.Component {
    constructor (props) {
        super(props);
        this.state = {tick: 0};
        this.refresh = () => this.setState(s => ({tick: s.tick + 1}));
        this.lastKey = '';
        this.onTargets = () => {
            const t = this.target();
            const key = t ? `${t.id}:${t.y < 0}:${depthOf(t)}:${pcState.vm.runtime.stageWidth}` : '';
            if (key !== this.lastKey) {
                this.lastKey = key;
                this.refresh();
            }
        };
    }
    componentDidMount () {
        const vm = pcState.vm;
        if (!vm) return;
        vm.on('targetsUpdate', this.onTargets);
        vm.runtime.on('STAGE_SIZE_CHANGED', this.refresh);
        this.unlisten = pcState.listen(this.refresh);
    }
    componentWillUnmount () {
        const vm = pcState.vm;
        if (!vm) return;
        vm.off('targetsUpdate', this.onTargets);
        vm.runtime.off('STAGE_SIZE_CHANGED', this.refresh);
        if (this.unlisten) this.unlisten();
    }
    target () {
        const vm = pcState.vm;
        const t = vm && vm.editingTarget;
        return t && !t.isStage ? t : null;
    }
    setScreen (bottom) {
        const t = this.target();
        if (!t) return;
        if (bottom && t.y >= 0) t.setXY(Math.max(-150, Math.min(150, t.x)), t.y - 240);
        if (!bottom && t.y < 0) t.setXY(t.x, t.y + 240);
        pcState.vm.emitTargetsUpdate();
        this.refresh();
    }
    setDepth (v) {
        const t = this.target();
        if (!t) return;
        const d = Number(v);
        t.extensionStorage.n3ds = Object.assign({}, t.extensionStorage.n3ds, {depth: Number.isFinite(d) ? d : 0});
        pcState.vm.runtime.emitProjectChanged();
        pcState.depthChanged();
        this.refresh();
    }
    render () {
        const t = this.target();
        if (!t) return null;
        const dual = isDualStage(pcState.vm.runtime);
        const bottom = t.y < 0;
        return (
            <div style={rowStyle}>
                {dual ? (
                    <span style={{display: 'flex', alignItems: 'center', gap: '0.3rem'}}>
                        {'Screen'}
                        <span style={{display: 'flex', borderRadius: '0.3rem', overflow: 'hidden'}}>
                            <span
                                style={btn(!bottom)}
                                onClick={() => this.setScreen(false)}
                            >{'Top'}</span>
                            <span
                                style={btn(bottom)}
                                onClick={() => this.setScreen(true)}
                            >{'Bottom'}</span>
                        </span>
                    </span>
                ) : (
                    <span>{pcState.settings.classicMirror === false ? 'Normal stage: shown on the top screen' :
                        'Normal stage: top screen, copied to the touch screen'}</span>
                )}
                <label style={{display: 'flex', alignItems: 'center', gap: '0.3rem'}}>
                    {'3D depth'}
                    <input
                        key={`${t.id}:${depthOf(t)}`}
                        defaultValue={depthOf(t)}
                        style={{width: '3.5rem', padding: '0.2rem', borderRadius: '0.3rem',
                            border: '1px solid hsla(0, 0%, 0%, 0.15)'}}
                        title="Positive pops out of the screen, negative sinks in. 10 is a good start."
                        type="number"
                        onBlur={e => this.setDepth(e.target.value)}
                        onKeyDown={e => {
                            if (e.key === 'Enter') e.target.blur();
                        }}
                    />
                </label>
            </div>
        );
    }
}

export default SpriteExtras;
