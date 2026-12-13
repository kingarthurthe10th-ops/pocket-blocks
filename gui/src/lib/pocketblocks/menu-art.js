// The HOME Menu icon and banner: automatic (stage picture + title), an uploaded picture of any kind,
// or drawn in Scratch's own paint editor. Custom pictures live as the costumes "icon" and "banner" of a
// hidden sprite called "3DS Home Menu", so they are saved inside the project and edited like any costume.
// The game itself never sees that sprite: the compiler leaves it out.
import {el, dialog, message} from './ui';
import {pcState, readSettings, updateSettings, gameTitle} from './state';
import {costumeUpload} from '../file-uploader';
import {emptySprite} from '../empty-assets';

export const ART_SPRITE = '3DS Home Menu';
const KINDS = {
    icon: {label: 'Icon', w: 48, h: 48, view: [96, 96],
        where: 'The small square picture on the HOME Menu (48 × 48 pixels).'},
    banner: {label: 'Banner', w: 256, h: 128, view: [256, 128],
        where: 'The big picture on the top screen when the game is selected (256 × 128, twice as wide as tall).'}
};

const host = () => (typeof window !== 'undefined' ? window.PocketBlocksHost : null);

export const findArtSprite = vm => vm.runtime.targets.find(t => t.isOriginal && !t.isStage && t.getName() === ART_SPRITE) || null;
const costumeIndex = (target, kind) => (target ? target.getCostumes().findIndex(c => c.name === kind) : -1);
export const artCostume = (vm, kind) => {
    const t = findArtSprite(vm);
    const i = costumeIndex(t, kind);
    return i >= 0 ? t.getCostumes()[i] : null;
};

const escapeXml = s => String(s).replace(/[<>&"']/g, c => ({'<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', '\'': '&apos;'}[c]));
const hueOf = title => {
    let h = 0x811c9dc5;
    for (const b of new TextEncoder().encode(title)) {
        h ^= b;
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return (h >>> 0) % 360;
};

// starting pictures for the paint editor, in the game's colour, at twice the real size
const template = (kind, title) => {
    const hue = hueOf(title);
    if (kind === 'icon') {
        const letter = escapeXml((title.trim()[0] || '?').toUpperCase());
        return `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96">
<rect x="2" y="2" width="92" height="92" rx="18" fill="hsl(${hue},70%,52%)"/>
<text x="48" y="66" font-size="54" text-anchor="middle" fill="#ffffff" font-family="Sans Serif" font-weight="bold">${letter}</text>
</svg>`;
    }
    const t = escapeXml(title.length > 22 ? `${title.slice(0, 21)}…` : title);
    return `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="128" viewBox="0 0 256 128">
<rect x="2" y="2" width="252" height="124" rx="14" fill="hsl(${hue},65%,50%)"/>
<text x="128" y="74" font-size="${t.length > 14 ? 20 : 26}" text-anchor="middle" fill="#ffffff" font-family="Sans Serif" font-weight="bold">${t}</text>
</svg>`;
};

const blankSvgCostume = (vm, svg) => new Promise((resolve, reject) => {
    costumeUpload(new TextEncoder().encode(svg).buffer, 'image/svg+xml', vm, list => resolve(list[0]), reject);
});

// makes the hidden sprite (if needed) without changing which sprite is being edited
const ensureArtSprite = async (vm, title) => {
    let t = findArtSprite(vm);
    if (t) return t;
    const before = vm.editingTarget && vm.editingTarget.id;
    await vm.addSprite(JSON.stringify(emptySprite(ART_SPRITE, 'pop', 'blank')));
    t = findArtSprite(vm);
    if (!t) throw new Error('Could not make the 3DS Home Menu sprite.');
    t.setVisible(false);
    if (before) vm.setEditingTarget(before);
    return t;
};

// puts a costume into the sprite as "icon" or "banner", replacing the old one
const putCostume = async (vm, kind, costume, title) => {
    const t = await ensureArtSprite(vm, title);
    costume.name = kind;
    // the old one goes first (renamed out of the way), so Scratch doesn't call the new one "icon2"
    const oldCostume = t.getCostumes()[costumeIndex(t, kind)] || null;
    if (oldCostume) oldCostume.name = `${kind} (old)`;
    try {
        await vm.addCostume(costume.md5, costume, t.id);
    } catch (e) {
        if (oldCostume) oldCostume.name = kind;
        throw e;
    }
    const drop = c => {
        const i = t.getCostumes().indexOf(c);
        if (i >= 0 && t.getCostumes().length > 1) t.deleteCostume(i);
    };
    if (oldCostume) drop(oldCostume);
    // the blank costume a new sprite starts with
    drop(t.getCostumes().find(c => c.name === 'blank'));
    const now = t.getCostumes().indexOf(costume);
    if (now >= 0 && costume.name !== kind) t.renameCostume(now, kind);
    t.setCostume(Math.max(0, t.getCostumes().indexOf(costume)));
    t.setVisible(false);
    vm.emitTargetsUpdate();
};

const ensureCostume = async (vm, kind, title) => {
    if (artCostume(vm, kind)) return;
    await putCostume(vm, kind, await blankSvgCostume(vm, template(kind, title)), title);
};

const readFile = file => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsArrayBuffer(file);
});

// Any picture the browser can open becomes a PNG costume (SVG stays a vector costume, editable as one).
// GIFs use their first frame. Big pictures are made smaller so the project stays small.
const MAX_SIDE = 1024;
const pictureToCostume = async (vm, file) => {
    const data = await readFile(file);
    const isSvg = /svg/i.test(file.type) || /\.svgz?$/i.test(file.name) ||
        /^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(new TextDecoder().decode(data.slice(0, 2048)));
    if (isSvg) {
        return new Promise((resolve, reject) => costumeUpload(data, 'image/svg+xml', vm, list => resolve(list[0]), reject));
    }
    const url = URL.createObjectURL(new Blob([data], {type: file.type || 'application/octet-stream'}));
    try {
        const img = await new Promise((resolve, reject) => {
            const i = new Image();
            i.onload = () => resolve(i);
            i.onerror = () => reject(new Error('unreadable'));
            i.src = url;
        });
        let w = img.naturalWidth, h = img.naturalHeight;
        if (!w || !h) throw new Error('unreadable');
        const s = Math.min(1, MAX_SIDE / Math.max(w, h));
        w = Math.max(1, Math.round(w * s));
        h = Math.max(1, Math.round(h * s));
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        c.getContext('2d').drawImage(img, 0, 0, w, h);
        const png = await new Promise(resolve => c.toBlob(resolve, 'image/png'));
        const buf = await png.arrayBuffer();
        return new Promise((resolve, reject) => costumeUpload(buf, 'image/png', vm, list => resolve(list[0]), reject));
    } finally {
        URL.revokeObjectURL(url);
    }
};

const bytesToBase64 = bytes => {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
};

// what the build will use for one kind: {data (base64), format} of the custom costume, or null for automatic
export const artForBuild = (vm, kind) => {
    const s = readSettings(vm);
    if (s[kind] !== 'custom') return null;
    const c = artCostume(vm, kind);
    if (!c || !c.asset) return null;
    return {data: bytesToBase64(c.asset.data), format: c.dataFormat || c.asset.dataFormat};
};

export const openMenuArt = (vm, projectTitle, {showCostumes, thumbnail} = {}) => {
    const h = host();
    const title = () => {
        const s = readSettings(vm);
        return (s.title && s.title !== 'My 3DS game' ? s.title : gameTitle(vm, projectTitle)) || 'Pocket Blocks game';
    };
    let d = null;
    const previews = {};
    const radios = {};

    const refresh = async () => {
        const s = readSettings(vm);
        for (const kind of Object.keys(KINDS)) {
            const custom = s[kind] === 'custom' && !!artCostume(vm, kind);
            radios[kind].auto.checked = !custom;
            radios[kind].custom.checked = custom;
            radios[kind].custom.disabled = !artCostume(vm, kind);
        }
        if (!h || !h.previewArt) return;
        const thumb = thumbnail ? await thumbnail(vm) : null;
        const r = await h.previewArt({title: title(), author: s.author || '', thumbnail: thumb,
            icon: artForBuild(vm, 'icon'), banner: artForBuild(vm, 'banner')});
        if (r && !r.error) {
            previews.icon.src = r.icon;
            previews.banner.src = r.banner;
        } else if (r && r.error) {
            message('Could not show the picture', r.error);
        }
    };
    const setMode = (kind, mode) => {
        updateSettings(vm, {[kind]: mode === 'custom' ? 'custom' : null});
        refresh();
    };

    const useFile = async (kind, file) => {
        try {
            const costume = await pictureToCostume(vm, file);
            await putCostume(vm, kind, costume, title());
            setMode(kind, 'custom');
            return true;
        } catch (e) {
            message('Could not use that picture',
                `${file.name} could not be opened as a picture. Pictures that work: SVG, PNG, JPG, GIF, BMP, WebP, AVIF and ICO.`);
            return false;
        }
    };
    const upload = kind => {
        const input = el('input', {type: 'file', accept: 'image/*,.svg,.svgz,.ico,.avif,.webp,.bmp,.gif,.jpg,.jpeg,.png'});
        input.addEventListener('change', () => {
            const file = input.files && input.files[0];
            if (file) useFile(kind, file);
        });
        input.click();
    };
    pcState.artDialog = {useFile, refresh: () => refresh()};   // used by the self-tests

    const draw = async kind => {
        try {
            await ensureCostume(vm, kind, title());
            updateSettings(vm, {[kind]: 'custom'});
            const t = findArtSprite(vm);
            t.setCostume(costumeIndex(t, kind));
            vm.setEditingTarget(t.id);
            if (d) d.close();
            if (showCostumes) showCostumes();
        } catch (e) {
            message('Could not open the paint editor', String(e && e.message ? e.message : e));
        }
    };

    const section = kind => {
        const k = KINDS[kind];
        const name = `pb-art-${kind}`;
        const auto = el('input', {type: 'radio', name, onChange: () => setMode(kind, 'auto')});
        const custom = el('input', {type: 'radio', name, onChange: () => setMode(kind, 'custom')});
        radios[kind] = {auto, custom};
        previews[kind] = el('img', {alt: `${k.label} preview`, 'data-pb-art': kind, style: {width: `${k.view[0]}px`, height: `${k.view[1]}px`,
            imageRendering: kind === 'icon' ? 'pixelated' : 'auto', background: 'repeating-conic-gradient(#eee 0 25%, #fff 0 50%) 0 0 / 12px 12px',
            borderRadius: '0.35rem', border: '1px solid hsla(0,0%,0%,0.12)', flex: 'none'}});
        return el('div', {style: {display: 'flex', gap: '1rem', alignItems: 'flex-start', marginBottom: '1rem'}},
            el('div', {style: {width: '256px', display: 'flex', justifyContent: 'center', flex: 'none'}}, previews[kind]),
            el('div', {style: {minWidth: 0}},
                el('h3', {style: {marginTop: 0}}, k.label),
                el('div', {className: 'pb-hint'}, k.where),
                el('label', {className: 'pb-check'}, auto, 'Automatic (the stage and the game\'s name)'),
                el('label', {className: 'pb-check'}, custom, 'My own picture'),
                el('div', {style: {display: 'flex', gap: '0.4rem', flexWrap: 'wrap', marginTop: '0.3rem'}},
                    el('button', {className: 'pb-btn', 'data-pb-upload': kind, onClick: () => upload(kind)}, 'Upload a picture…'),
                    el('button', {className: 'pb-btn', 'data-pb-draw': kind, onClick: () => draw(kind)}, 'Draw it in the paint editor'))));
    };

    d = dialog('Icon and banner', el('div', {},
        section('icon'),
        section('banner'),
        el('div', {className: 'pb-hint'},
            `Your pictures are kept as the costumes "icon" and "banner" of a hidden sprite called "${ART_SPRITE}". ` +
            'Edit them there any time; the whole drawing is fitted into the icon or banner. That sprite is not part of the game.')
    ), [{label: 'Done', primary: true, onClick: c => c()}], {onClose: () => {
        pcState.artDialog = null;
    }});
    d.modal.style.width = 'min(640px, 94vw)';
    refresh();
    return d;
};
