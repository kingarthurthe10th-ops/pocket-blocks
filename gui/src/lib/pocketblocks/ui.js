// Small DOM dialogs in the editor's style, used by the 3DS menu.
const ACCENT = '#e5383b';

let styleAdded = false;
const addStyle = () => {
    if (styleAdded) return;
    styleAdded = true;
    const st = document.createElement('style');
    st.textContent = `
.pb-overlay{position:fixed;inset:0;background:hsla(215,100%,65%,0.9);z-index:5000;display:flex;align-items:center;justify-content:center;font-family:"Helvetica Neue",Helvetica,Arial,sans-serif}
.pb-modal{background:#fff;border-radius:0.5rem;box-shadow:0 0 0 4px hsla(0,0%,100%,0.25);width:min(560px,94vw);max-height:90vh;display:flex;flex-direction:column;overflow:hidden;color:hsla(225,15%,40%,1)}
.pb-head{background:${ACCENT};color:#fff;font-weight:bold;font-size:1rem;height:3.125rem;display:flex;align-items:center;justify-content:center;position:relative;flex:none}
.pb-close{position:absolute;right:0.75rem;top:0.7rem;width:1.75rem;height:1.75rem;border-radius:50%;background:hsla(0,0%,0%,0.15);border:none;color:#fff;font-size:1rem;cursor:pointer;line-height:1.75rem}
.pb-body{padding:1rem 1.25rem;overflow:auto;font-size:0.875rem;line-height:1.45}
.pb-body h3{margin:0.9rem 0 0.35rem;font-size:0.9rem;color:hsla(225,15%,30%,1)}
.pb-foot{display:flex;justify-content:flex-end;gap:0.5rem;padding:0.75rem 1.25rem;border-top:1px solid hsla(0,0%,0%,0.08);flex:none}
.pb-btn{border:none;border-radius:0.25rem;padding:0.55rem 1.1rem;font-weight:bold;font-size:0.85rem;cursor:pointer;background:hsla(0,0%,0%,0.08);color:hsla(225,15%,40%,1)}
.pb-btn.pb-primary{background:${ACCENT};color:#fff}
.pb-btn:disabled{opacity:0.5;cursor:default}
.pb-field{display:flex;flex-direction:column;gap:0.25rem;margin-bottom:0.65rem}
.pb-field input[type=text],.pb-field textarea,.pb-body select{border:1px solid hsla(0,0%,0%,0.15);border-radius:0.35rem;padding:0.45rem 0.55rem;font-size:0.85rem;font-family:inherit;color:inherit}
.pb-field input:focus,.pb-field textarea:focus{outline:none;border-color:${ACCENT};box-shadow:0 0 0 3px rgba(229,56,59,0.2)}
.pb-check{display:flex;align-items:center;gap:0.5rem;margin:0.35rem 0}
.pb-keys{display:grid;grid-template-columns:1fr 1fr;gap:0.3rem 0.8rem;margin-top:0.3rem}
.pb-keys label{display:flex;justify-content:space-between;align-items:center;gap:0.5rem}
.pb-hint{font-size:0.78rem;color:hsla(225,15%,50%,1)}
.pb-log{background:hsla(215,50%,96%,1);border-radius:0.35rem;padding:0.5rem 0.65rem;font-family:Consolas,monospace;font-size:0.75rem;white-space:pre-wrap;max-height:14rem;overflow:auto;margin-top:0.5rem}
.pb-bar{height:0.5rem;border-radius:0.25rem;background:hsla(0,0%,0%,0.08);overflow:hidden;margin:0.75rem 0}
.pb-bar>div{height:100%;width:30%;background:${ACCENT};border-radius:0.25rem;animation:pbslide 1.1s ease-in-out infinite}
@keyframes pbslide{0%{margin-left:-30%}100%{margin-left:100%}}
.pb-table{border-collapse:collapse;width:100%;font-size:0.8rem}
.pb-table td{padding:0.2rem 0.4rem;border-bottom:1px solid hsla(0,0%,0%,0.06)}
.pb-table td:first-child{font-weight:bold;white-space:nowrap}
.pb-path{font-family:Consolas,monospace;font-size:0.78rem;word-break:break-all;background:hsla(215,50%,96%,1);padding:0.2rem 0.4rem;border-radius:0.25rem}
`;
    document.head.appendChild(st);
};

export const el = (tag, attrs = {}, ...children) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
        if (k === 'style' && typeof v === 'object') Object.assign(e.style, v);
        else if (k.startsWith('on')) e.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k === 'className') e.className = v;
        else if (v !== false && v !== null && v !== undefined) e.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) {
        if (c === null || c === undefined || c === false) continue;
        e.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    }
    return e;
};

// opens a dialog; returns {close, body, foot, setButtons}
export const dialog = (title, body, buttons = [], opts = {}) => {
    addStyle();
    const overlay = el('div', {className: 'pb-overlay'});
    const foot = el('div', {className: 'pb-foot'});
    const close = () => {
        overlay.remove();
        if (opts.onClose) opts.onClose();
    };
    const modal = el('div', {className: 'pb-modal', role: 'dialog'},
        el('div', {className: 'pb-head'}, title,
            opts.noClose ? null : el('button', {className: 'pb-close', title: 'Close', onClick: close}, '✕')),
        el('div', {className: 'pb-body'}, body),
        foot);
    const setButtons = list => {
        foot.innerHTML = '';
        for (const b of list) {
            foot.appendChild(el('button', {className: `pb-btn${b.primary ? ' pb-primary' : ''}`, onClick: () => b.onClick(close)},
                b.label));
        }
        foot.style.display = list.length ? 'flex' : 'none';
    };
    setButtons(buttons);
    overlay.appendChild(modal);
    overlay.addEventListener('mousedown', e => {
        if (e.target === overlay && !opts.noClose) close();
    });
    overlay.addEventListener('keydown', e => e.stopPropagation());
    document.body.appendChild(overlay);
    return {close, foot, setButtons, modal};
};

export const message = (title, text) => dialog(title, el('div', {style: {whiteSpace: 'pre-wrap'}}, text),
    [{label: 'OK', primary: true, onClick: c => c()}]);
