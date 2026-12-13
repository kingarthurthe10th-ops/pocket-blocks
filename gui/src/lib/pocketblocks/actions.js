// What the 3DS menu does. Building and emulator/console work happens in the desktop app
// (window.PocketBlocksHost); in a plain browser these explain that the desktop app is needed.
import {dialog, el, message} from './ui';
import {pcState, readSettings, updateSettings, isDualStage, gameTitle} from './state';
import {openMenuArt as openMenuArtDialog} from './menu-art';
import {setTwoScreens} from './index';
import {PC_KEYS} from './n3ds-extension';

const host = () => (typeof window !== 'undefined' && window.PocketBlocksHost) || null;

export const MENU_ICON = `data:image/svg+xml;base64,${btoa(`<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20">
<rect x="3.5" y="1" width="13" height="8.4" rx="1.6" fill="#fff"/><rect x="5" y="2.5" width="10" height="5.4" rx="0.5" fill="#e5383b"/>
<rect x="3.5" y="10.6" width="13" height="8.4" rx="1.6" fill="#fff"/><rect x="6" y="12.1" width="8" height="5.4" rx="0.5" fill="#e5383b"/></svg>`)}`;

export const LOGO = `data:image/svg+xml;base64,${btoa(`<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40">
<rect x="7" y="2" width="26" height="36" rx="5" fill="#fff"/>
<rect x="10" y="5" width="20" height="13" rx="2" fill="#e5383b"/>
<rect x="12.5" y="21.5" width="15" height="10" rx="1.5" fill="#4c97ff"/>
<path d="M14 9.5h5v-2.5h3v2.5h4v6h-12z" fill="#ffbf00"/>
<circle cx="10.5" cy="34.5" r="1.5" fill="#999"/><circle cx="29.5" cy="34.5" r="1.5" fill="#999"/></svg>`)}`;

const needDesktop = () => message('Desktop app needed',
    'Building 3DS games, the emulator and sending to a 3DS work in the Pocket Blocks desktop app.');


// A square picture of the stage for the HOME Menu icon and banner (top screen when using both screens).
const thumbnail = vm => new Promise(resolve => {
    const r = vm.renderer;
    if (!r) return resolve(null);
    r.requestSnapshot(url => {
        const img = new Image();
        img.onload = () => {
            const c = document.createElement('canvas');
            c.width = c.height = 128;
            const ctx = c.getContext('2d');
            const dual = isDualStage(vm.runtime);
            const h = dual ? img.height / 2 : img.height;
            const side = Math.min(img.width, h);
            ctx.drawImage(img, (img.width - side) / 2, (h - side) / 2, side, side, 0, 0, 128, 128);
            resolve(c.toDataURL('image/png'));
        };
        img.onerror = () => resolve(null);
        img.src = url;
    });
    r.draw();
});

const packProject = async (vm, projectTitle) => {
    const title = gameTitle(vm, projectTitle);
    const settings = readSettings(vm);
    if (!settings.title || settings.title === 'My 3DS game') settings.title = title;
    const blob = await vm.saveProjectSb3();
    const sb3 = await blob.arrayBuffer();
    const thumb = await thumbnail(vm);
    return {sb3, thumbnail: thumb, settings, title};
};

const progress = title => {
    const log = el('div', {className: 'pb-log'});
    const status = el('div', {}, 'Starting…');
    const bar = el('div', {className: 'pb-bar'}, el('div'));
    const d = dialog(title, el('div', {}, status, bar, log), [], {noClose: true});
    return {
        d,
        line (s) {
            status.textContent = s;
            log.textContent += `${s}\n`;
            log.scrollTop = log.scrollHeight;
        },
        done () {
            bar.remove();
        }
    };
};

const showWarnings = warnings => {
    if (!warnings || !warnings.length) return null;
    return el('div', {},
        el('h3', {}, 'Blocks the 3DS does not have'),
        el('div', {className: 'pb-hint'}, 'These are skipped on the 3DS: ', warnings.join(', ')));
};

export const build = async (vm, projectTitle, formats) => {
    const h = host();
    if (!h) return needDesktop();
    const folder = await h.chooseFolder();
    if (!folder) return;
    const p = progress('Building for 3DS');
    const off = h.onLog(s => p.line(s));
    try {
        const job = await packProject(vm, projectTitle);
        const r = await h.build(Object.assign(job, {formats, outDir: folder}));
        p.done();
        off();
        p.d.close();
        if (r.error) {
            message('Build failed', r.error);
            return;
        }
        const rows = [];
        if (r.outputs['3dsx']) rows.push(el('tr', {}, el('td', {}, '.3dsx'), el('td', {}, el('span', {className: 'pb-path'}, r.outputs['3dsx']))));
        if (r.outputs.cia) rows.push(el('tr', {}, el('td', {}, '.cia'), el('td', {}, el('span', {className: 'pb-path'}, r.outputs.cia))));
        const qr = r.outputs.cia ? qrSection(h, r.outputs.cia) : null;
        dialog('Your 3DS game is ready', el('div', {},
            el('table', {className: 'pb-table'}, rows),
            qr ? qr.el : null,
            el('h3', {}, 'Putting it on a 3DS'),
            el('div', {}, '.3dsx: copy it to the SD card\'s /3ds folder and open it from the Homebrew Launcher.'),
            el('div', {}, '.cia: install it with FBI. It then gets its own icon on the HOME Menu. Or use 3DS ▸ Send to my 3DS.'),
            r.classic ? el('div', {className: 'pb-hint', style: {marginTop: '0.5rem'}},
                'This project uses the normal 480 × 360 stage, so it plays on the top screen. Turn on 3DS ▸ Use both screens to design for both.') : null,
            showWarnings(r.warnings),
            el('div', {className: 'pb-hint', style: {marginTop: '0.5rem'}},
                `${r.stats.textures} costumes, ${r.stats.sounds} sounds, ${r.stats.textureMB.toFixed(1)} MB of pictures.`)
        ), [
            {label: 'Show in folder', onClick: c => {
                h.reveal(r.outputs['3dsx'] || r.outputs.cia); c();
            }},
            {label: 'Done', primary: true, onClick: c => c()}
        ], {onClose: () => qr && qr.stop()});
    } catch (e) {
        off();
        p.d.close();
        message('Build failed', String(e && e.message ? e.message : e));
    }
};

// "Install with a QR code": FBI on the 3DS scans it and downloads the .cia from this PC.
const qrSection = (h, cia) => {
    const img = el('img', {alt: 'QR code for installing with FBI', style: {width: '230px', height: '230px', imageRendering: 'pixelated',
        background: '#fff', borderRadius: '0.35rem', border: '1px solid hsla(0,0%,0%,0.12)', flex: 'none'}});
    const status = el('div', {className: 'pb-hint', style: {marginTop: '0.4rem'}}, 'Making the QR code…');
    const pick = el('select', {style: {marginTop: '0.4rem', maxWidth: '100%'}});
    const pickRow = el('div', {style: {display: 'none'}}, el('div', {className: 'pb-hint', style: {marginTop: '0.5rem'}},
        'If FBI can\'t download it, try another address of this PC:'), pick);
    const url = el('div', {className: 'pb-path', style: {marginTop: '0.4rem', fontSize: '0.7rem'}});
    let id = null;
    const show = address => h.qr(cia, address).then(q => {
        if (q.error) {
            status.textContent = q.error;
            return;
        }
        id = q.id;
        img.src = q.dataUrl;
        url.textContent = q.url;
        status.textContent = 'Waiting for the 3DS…';
        if (q.addresses.length > 1) {
            pick.innerHTML = '';
            for (const a of q.addresses) pick.appendChild(el('option', {value: a.address}, `${a.address}  (${a.name})`));
            pick.value = q.address;
            pickRow.style.display = '';
        }
    });
    pick.addEventListener('change', () => show(pick.value));
    const mb = n => (n / 1048576).toFixed(1);
    const off = h.onQrProgress && h.onQrProgress(e => {
        if (e.id !== id) return;
        if (e.ev === 'start') status.textContent = 'The 3DS is downloading the game…';
        else if (e.ev === 'progress') status.textContent = `The 3DS is downloading the game… ${mb(e.sent)} of ${mb(e.total)} MB`;
        else if (e.ev === 'done') status.textContent = 'Sent! FBI installs it now; it then appears on the HOME Menu.';
        else if (e.ev === 'stopped') status.textContent = 'The download stopped. Scan the code again to retry.';
    });
    show();
    return {
        el: el('div', {style: {display: 'flex', gap: '1rem', alignItems: 'flex-start', marginTop: '0.8rem'}},
            img,
            el('div', {style: {minWidth: 0}},
                el('h3', {style: {marginTop: 0}}, 'Install with a QR code'),
                el('div', {}, 'On your 3DS, open FBI ▸ Remote Install ▸ Scan QR Code, point the camera at this code and press A.'),
                el('div', {className: 'pb-hint', style: {marginTop: '0.3rem'}},
                    'The 3DS must be on the same Wi-Fi as this PC. Keep this window open until it finishes. ' +
                    'If Windows asks whether Pocket Blocks may use the network, allow it on private networks.'),
                status, pickRow, url)),
        stop: () => off && off()
    };
};

export const playInEmulator = async (vm, projectTitle) => {
    const h = host();
    if (!h) return needDesktop();
    const p = progress('Starting the 3DS emulator');
    const off = h.onLog(s => p.line(s));
    try {
        const job = await packProject(vm, projectTitle);
        const r = await h.play(job);
        off();
        p.d.close();
        if (r.error) message('Could not start the emulator', r.error);
    } catch (e) {
        off();
        p.d.close();
        message('Could not start the emulator', String(e.message || e));
    }
};

export const sendToConsole = async (vm, projectTitle) => {
    const h = host();
    if (!h) return needDesktop();
    const prefs = await h.getPrefs();
    const ip = el('input', {type: 'text', value: prefs.consoleIp || '', placeholder: '192.168.1.50'});
    dialog('Send to my 3DS', el('div', {},
        el('div', {}, 'On your 3DS, open FBI and choose Remote Install ▸ Receive URLs over the network.'),
        el('div', {className: 'pb-field', style: {marginTop: '0.75rem'}}, el('span', {}, '3DS IP address (leave empty to find it)'), ip),
        el('div', {className: 'pb-hint'}, 'Pocket Blocks looks for the 3DS on your Wi-Fi by itself; if that doesn\'t work, type the IP address ' +
            'FBI shows. The game is built as a .cia and installed straight onto the 3DS.')
    ), [
        {label: 'Cancel', onClick: c => c()},
        {label: 'Send', primary: true, onClick: async c => {
            const typed = ip.value.trim();
            const m = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/.exec(typed);
            if (typed && !m) {
                ip.style.borderColor = '#e5383b';
                ip.focus();
                return;
            }
            const addr = m ? m[1] : '';
            c();
            if (addr) h.setPrefs({consoleIp: addr});
            const p = progress('Sending to your 3DS');
            const off = h.onLog(s => p.line(s));
            try {
                const job = await packProject(vm, projectTitle);
                const r = await h.send(Object.assign(job, {ip: addr}));
                off();
                p.d.close();
                if (r.error) message('Sending failed', r.error);
                else message('Installed', `${job.title} is installed on your 3DS. Find it on the HOME Menu.`);
            } catch (e) {
                off();
                p.d.close();
                message('Sending failed', String(e.message || e));
            }
        }}
    ]);
    setTimeout(() => ip.focus(), 50);
};

export const toggleTwoScreens = vm => {
    const dual = isDualStage(vm.runtime);
    if (!dual) {
        dialog('Use both 3DS screens', el('div', {},
            el('div', {}, 'The stage becomes 400 × 480: the top screen on top and the touch screen below it. Sprites move freely between them.'),
            el('div', {style: {marginTop: '0.5rem'}}, 'Sprites move up 120 steps onto the top screen. Backdrops stay centred on the line between the screens, so you may want to redraw them at 400 × 480.')
        ), [
            {label: 'Cancel', onClick: c => c()},
            {label: 'Use both screens', primary: true, onClick: c => {
                setTwoScreens(vm, true); c();
            }}
        ]);
    } else {
        setTwoScreens(vm, false);
    }
};

export {toggleVirtual3DS, isVirtual3DSOpen} from './virtual3ds';

export const toggleAnaglyph = () => {
    pcState.anaglyph = !pcState.anaglyph;
    pcState.changed('anaglyph');
};

let relayOn = false;
export const relayRunning = () => relayOn;
export const toggleRelay = async () => {
    const h = host();
    if (!h) return needDesktop();
    if (relayOn) {
        await h.relayStop();
        relayOn = false;
        return;
    }
    const r = await h.relayStart();
    if (r.error) {
        message('Online server', r.error);
        return;
    }
    relayOn = true;
    message('Online server running', `Games can now play online through this PC.\n\nOn this network use: ${r.addresses.join(' or ')}\nPort: ${r.port}\n\n` +
        `Put that address in 3DS ▸ 3DS game settings ▸ Online server (or use the "use online server" block). ` +
        `For players outside your home, forward TCP port ${r.port} on your router to this PC.`);
};

const KEY_CHOICES = ['', 'A', 'B', 'X', 'Y', 'L', 'R', 'ZL', 'ZR', 'START', 'SELECT', 'up', 'down', 'left', 'right',
    'D-pad up', 'D-pad down', 'D-pad left', 'D-pad right', 'C-stick up', 'C-stick down', 'C-stick left', 'C-stick right'];
const DEFAULT_KEYMAP = {
    'space': ['A'], 'up arrow': ['up'], 'down arrow': ['down'], 'left arrow': ['left'], 'right arrow': ['right'],
    'w': ['up'], 'a': ['left'], 's': ['down'], 'd': ['right'],
    'enter': ['START'], 'z': ['B'], 'x': ['A'], 'c': ['Y'], 'shift': ['R'], 'q': ['L'], 'e': ['R'], 'f': ['X'], 'r': ['Y']
};

const keysUsed = vm => {
    const keys = new Set();
    for (const t of vm.runtime.targets) {
        if (!t.isOriginal) continue;
        for (const b of Object.values(t.blocks._blocks)) {
            if (b.opcode === 'event_whenkeypressed' && b.fields.KEY_OPTION) keys.add(b.fields.KEY_OPTION.value);
            if (b.opcode === 'sensing_keyoptions' && b.fields.KEY_OPTION) keys.add(b.fields.KEY_OPTION.value);
        }
    }
    keys.delete('any');
    return [...keys];
};

export const openSettings = (vm, projectTitle) => {
    const s = readSettings(vm);
    if (!s.title || s.title === 'My 3DS game') s.title = projectTitle || s.title;
    const input = (value, placeholder) => el('input', {type: 'text', value: value || '', placeholder: placeholder || ''});
    const title = input(s.title, 'My 3DS game');
    const author = input(s.author, 'Your name');
    const desc = input(s.description, 'Made with Pocket Blocks');
    const server = input(s.server, 'example.com:47820');
    const fps60 = el('input', {type: 'checkbox'});
    fps60.checked = !!s.fps60;
    const mirror = el('input', {type: 'checkbox'});
    mirror.checked = s.classicMirror !== false;
    const p2p = el('input', {type: 'checkbox'});
    p2p.checked = s.p2p !== false;
    const keymap = Object.assign({}, DEFAULT_KEYMAP, s.keymap || {});
    const used = keysUsed(vm);
    const shown = [...new Set(used.concat(['space', 'up arrow', 'down arrow', 'left arrow', 'right arrow']))];
    const selects = {};
    const keyRows = shown.map(k => {
        const sel = el('select', {}, KEY_CHOICES.map(c => el('option', {value: c}, c || '(nothing)')));
        sel.value = (keymap[k] && keymap[k][0]) || '';
        selects[k] = sel;
        return el('label', {}, el('span', {}, `${k} key`), sel);
    });
    dialog('3DS game settings', el('div', {},
        el('div', {className: 'pb-field'}, el('span', {}, 'Game title (HOME Menu name)'), title),
        el('div', {className: 'pb-field'}, el('span', {}, 'Made by'), author),
        el('div', {className: 'pb-field'}, el('span', {}, 'Description'), desc),
        el('h3', {}, 'Keyboard keys on the 3DS'),
        el('div', {className: 'pb-hint'}, '"When key pressed" and "key pressed?" blocks react to these 3DS buttons.',
            used.length ? ` Keys this game uses: ${used.join(', ')}.` : ''),
        el('div', {className: 'pb-keys'}, keyRows),
        el('h3', {}, 'Playing'),
        el('label', {className: 'pb-check'}, fps60, 'Run at 60 frames per second (smoother, but heavy games may slow down on an old 3DS)'),
        isDualStage(vm.runtime) ? null :
            el('label', {className: 'pb-check'}, mirror, 'Classic stage: also show the game on the touch screen so it can be tapped'),
        el('h3', {}, 'Online'),
        el('div', {className: 'pb-field'}, el('span', {}, 'Online server for "online" rooms (address:port)'), server),
        el('div', {className: 'pb-hint'}, 'Run one with 3DS ▸ Run an online server on this PC, or on any computer with Node.js: node relay/server.js'),
        el('label', {className: 'pb-check'}, p2p, 'Direct connections (peer-to-peer) in online rooms'),
        el('div', {className: 'pb-hint'}, 'Players connect straight to each other when their routers allow it, for less lag; ' +
            'the rest go through the server. Players in a room then see each other\'s internet addresses, ' +
            'so turn this off for games played with strangers if that matters.')
    ), [
        {label: 'Cancel', onClick: c => c()},
        {label: 'Save', primary: true, onClick: c => {
            const km = {};
            for (const [k, sel] of Object.entries(selects)) {
                const def = DEFAULT_KEYMAP[k] ? DEFAULT_KEYMAP[k][0] : '';
                if (sel.value !== def) km[k] = sel.value ? [sel.value] : [];
            }
            updateSettings(vm, {
                title: title.value.trim(),
                author: author.value.trim(),
                description: desc.value.trim(),
                server: server.value.trim(),
                fps60: fps60.checked || null,
                classicMirror: mirror.checked ? null : false,
                p2p: p2p.checked ? null : false,
                keymap: Object.keys(km).length ? km : null
            });
            c();
        }}
    ]);
    setTimeout(() => title.focus(), 50);
};

export const openHelp = () => {
    const rows = Object.entries(PC_KEYS).slice(0, 14).map(([b, keys]) => el('tr', {}, el('td', {}, b), el('td', {}, keys.join(' or '))));
    dialog('3DS controls and help', el('div', {},
        el('h3', {}, 'Trying 3DS blocks on this PC'),
        el('table', {className: 'pb-table'}, rows,
            el('tr', {}, el('td', {}, 'C-stick'), el('td', {}, 'I J K L')),
            el('tr', {}, el('td', {}, 'Touch screen'), el('td', {}, 'click on the lower half of the stage'))),
        el('h3', {}, 'Virtual 3DS'),
        el('div', {}, '3DS ▸ Virtual 3DS opens a 3D console that plays your project like the real one. Click its buttons, drag the sticks, the 3D slider and the touch screen, and drag the console itself to tilt and turn it (the tilt, accelerometer and gyro blocks feel it). Right-drag walks around it; with the 3D slider up, look at the top screen from the side to see the 3D.'),
        el('h3', {}, 'The stage'),
        el('div', {}, 'With both screens on, the stage is 400 × 480. y from 0 to 240 is the top screen, y from 0 to -240 is the touch screen, which is only 320 wide (x from -160 to 160). Sprites can cross between screens.'),
        el('h3', {}, '3D'),
        el('div', {}, 'Give a sprite a 3D depth in the sprite panel or with the 3D blocks. Positive numbers pop out of the screen, negative numbers sink in. Turn on 3DS ▸ 3D preview and use red/cyan glasses to check it here, or look at the virtual 3DS from the side.'),
        el('h3', {}, 'Pen layers'),
        el('div', {}, 'The Pen has two layers. The normal one is behind every sprite, as in Scratch. The top pen layer sits among the sprites: "draw on [top] pen layer" makes this sprite\'s pen and stamp go on it, "move top pen layer to front / back" and "move top pen layer forward / backward" move it like a sprite (sprites count it as a layer too), and "erase [top] pen layer" clears just that layer. Erase all clears both. Clones draw on the same layer as the sprite they came from.'),
        el('h3', {}, 'Playing together'),
        el('div', {}, '"nearby" uses the 3DS\'s local wireless play (no router needed). "same Wi-Fi" finds games on the same network. "online" goes through an online server, so players can be anywhere. ' +
            'Rooms only see games with the same title. Use "set my shared [x] to ..." for things like positions: every player gets every other player\'s shared values about 20 times a second.'),
        el('h3', {}, 'On the 3DS'),
        el('div', {}, 'Press SELECT + START in any game for the pause menu (resume, restart, quit).')
    ), [{label: 'OK', primary: true, onClick: c => c()}]);
};

export const openMenuArt = (vm, projectTitle, showCostumes) => openMenuArtDialog(vm, projectTitle, {showCostumes, thumbnail});
