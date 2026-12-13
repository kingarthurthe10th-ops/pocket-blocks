// A normal Scratch project (480 x 360) on the 3DS: the game is shrunk to 320 x 240 in the middle of the top screen,
// and, unless that is turned off in 3DS > Settings, a copy fills the touch screen, where tapping works like the mouse.
// This draws the same thing around the editor's stage: the top screen's side bars and the touch screen copy.
// The copy shows the stage picture and the variable monitors; clicks on it are passed to the real stage, so
// "when this sprite clicked", mouse x/y and dragging sprites all work there too.
import PropTypes from 'prop-types';
import React from 'react';
import {pcState} from '../../lib/pocketblocks/state';

const STRIPES = 'repeating-linear-gradient(135deg, rgba(20,20,30,0.85) 0 6px, rgba(40,40,55,0.85) 6px 12px)';

class ClassicScreens extends React.Component {
    constructor (props) {
        super(props);
        this.state = {mirror: pcState.settings.classicMirror !== false};
        this.dragging = false;
        this.setMirrorEl = el => {
            this.mirrorEl = el;
        };
        this.setRoot = el => {
            this.root = el;
        };
        this.setMonitorsEl = el => {
            this.monitorsEl = el;
        };
        this.onSettings = what => {
            if (what !== 'settings' && what !== 'project') return;
            const mirror = pcState.settings.classicMirror !== false;
            if (mirror !== this.state.mirror) this.setState({mirror});
        };
        this.onMouseDown = this.onMouseDown.bind(this);
        this.onDoubleClick = this.onDoubleClick.bind(this);
        this.onWindowMouse = this.onWindowMouse.bind(this);
        this.copyMonitors = this.copyMonitors.bind(this);
    }
    componentDidMount () {
        this.unlisten = pcState.listen(this.onSettings);
        window.addEventListener('mousemove', this.onWindowMouse, true);
        window.addEventListener('mouseup', this.onWindowMouse, true);
        this.attach();
    }
    componentDidUpdate () {
        this.attach();
    }
    componentWillUnmount () {
        if (this.unlisten) this.unlisten();
        window.removeEventListener('mousemove', this.onWindowMouse, true);
        window.removeEventListener('mouseup', this.onWindowMouse, true);
        this.detach();
    }
    // Hooks the touch screen copy up to the stage renderer (see anaglyph.js) and to the monitors.
    attach () {
        if (!this.state.mirror) {
            this.detach();
            return;
        }
        pcState.mirrorCanvas = this.mirrorEl;
        const vm = pcState.vm;
        if (vm && vm.renderer) vm.renderer.dirty = true;
        const game = this.root && this.root.parentElement.querySelector('[data-pb-game]');
        const source = game && game.querySelector('[class*="monitor-wrapper"]');
        if (source !== this.monitorSource) {
            if (this.observer) this.observer.disconnect();
            this.monitorSource = source;
            if (source) {
                this.observer = new MutationObserver(() => {
                    if (!this.frame) this.frame = requestAnimationFrame(this.copyMonitors);
                });
                this.observer.observe(source, {subtree: true, childList: true, attributes: true, characterData: true});
            }
        }
        this.copyMonitors();
    }
    detach () {
        if (pcState.mirrorCanvas === this.mirrorEl || !this.state.mirror) pcState.mirrorCanvas = null;
        if (this.observer) this.observer.disconnect();
        this.observer = null;
        this.monitorSource = null;
        if (this.frame) cancelAnimationFrame(this.frame);
        this.frame = null;
    }
    copyMonitors () {
        this.frame = null;
        if (!this.monitorsEl) return;
        const copy = this.monitorSource ? this.monitorSource.cloneNode(true) : null;
        if (copy) copy.style.pointerEvents = 'none';
        this.monitorsEl.replaceChildren(...(copy ? [copy] : []));
    }
    // Sends a mouse event to the real stage, at the same spot of the game.
    forward (type, e, target) {
        const c = this.props.canvas.getBoundingClientRect();
        const m = this.mirrorEl.getBoundingClientRect();
        if (!m.width || !m.height) return;
        const ev = new MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            view: window,
            detail: e.detail,
            clientX: c.left + ((e.clientX - m.left) * c.width / m.width),
            clientY: c.top + ((e.clientY - m.top) * c.height / m.height),
            button: e.button,
            buttons: e.buttons,
            shiftKey: e.shiftKey,
            ctrlKey: e.ctrlKey,
            altKey: e.altKey,
            metaKey: e.metaKey
        });
        ev.pbForwarded = true;
        target.dispatchEvent(ev);
    }
    onMouseDown (e) {
        if (!this.state.mirror || e.pbForwarded) return;
        e.preventDefault();
        e.stopPropagation();
        if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
        this.dragging = e.button === 0;
        this.forward('mousedown', e, this.props.canvas);
    }
    onDoubleClick (e) {
        if (!this.state.mirror || e.pbForwarded) return;
        e.stopPropagation();
        this.forward('dblclick', e, this.props.canvas);
    }
    // Moves over the copy (and a drag that started on it) are moves over the real stage.
    onWindowMouse (e) {
        if (e.pbForwarded || !this.state.mirror || !this.mirrorEl) return;
        const over = this.mirrorEl.contains(e.target);
        if (!over && !this.dragging) return;
        e.stopPropagation();
        if (e.type === 'mouseup') this.dragging = false;
        this.forward(e.type, e, document);
    }
    render () {
        const {width, height, gameLeft, gameWidth, gameHeight} = this.props;
        const half = height / 2;
        const font = Math.max(8, Math.round(width / 48));
        const bar = (left, top) => ({position: 'absolute', left, top, width: gameLeft, height: half,
            background: STRIPES, pointerEvents: 'none'});
        const label = {
            position: 'absolute',
            left: 0,
            width: gameLeft,
            height: half,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            writingMode: 'vertical-rl',
            transform: 'rotate(180deg)',
            fontSize: font,
            fontWeight: 'bold',
            letterSpacing: 1,
            color: 'rgba(255,255,255,0.45)',
            fontFamily: 'Helvetica Neue, Helvetica, Arial, sans-serif',
            userSelect: 'none',
            pointerEvents: 'none'
        };
        return (
            <div
                ref={this.setRoot}
                style={{position: 'absolute', left: 0, top: 0, width, height, pointerEvents: 'none'}}
            >
                <div style={bar(0, 0)} />
                <div style={bar(gameLeft + gameWidth, 0)} />
                <div style={bar(0, half)} />
                <div style={bar(gameLeft + gameWidth, half)} />
                <div style={{...label, top: 0}}>{'TOP SCREEN'}</div>
                <div style={{...label, top: half}}>{'TOUCH SCREEN'}</div>
                <div
                    style={{position: 'absolute', left: gameLeft, top: half, width: gameWidth, height: half,
                        overflow: 'hidden', background: '#000', pointerEvents: this.state.mirror ? 'auto' : 'none'}}
                    onDoubleClick={this.onDoubleClick}
                    onMouseDown={this.onMouseDown}
                >
                    {this.state.mirror ? (
                        <React.Fragment>
                            <canvas
                                ref={this.setMirrorEl}
                                style={{display: 'block', width: gameWidth, height: gameHeight}}
                            />
                            <div
                                ref={this.setMonitorsEl}
                                style={{position: 'absolute', left: 0, top: 0, width: gameWidth, height: gameHeight,
                                    pointerEvents: 'none'}}
                            />
                        </React.Fragment>
                    ) : (
                        <div
                            style={{height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center',
                                textAlign: 'center', padding: '0 1rem', boxSizing: 'border-box', fontSize: font + 2,
                                color: 'rgba(255,255,255,0.6)', fontFamily: 'Helvetica Neue, Helvetica, Arial, sans-serif'}}
                        >
                            {'The touch screen stays blank in this game. Turn the copy on in 3DS ▸ Settings.'}
                        </div>
                    )}
                </div>
                <div
                    style={{position: 'absolute', left: 0, right: 0, top: half, height: 0,
                        borderTop: '2px dashed rgba(229, 56, 59, 0.75)', pointerEvents: 'none'}}
                />
            </div>
        );
    }
}

ClassicScreens.propTypes = {
    canvas: PropTypes.instanceOf(Element).isRequired,
    gameHeight: PropTypes.number.isRequired,
    gameLeft: PropTypes.number.isRequired,
    gameWidth: PropTypes.number.isRequired,
    height: PropTypes.number.isRequired,
    width: PropTypes.number.isRequired
};

export default ClassicScreens;
