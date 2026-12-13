// Self-driving test of the editor window: runs hidden (nothing appears on screen), performs steps
// and saves screenshots. Used by: electron . --selftest <outDir> [steps.json]
'use strict';
const fs = require('fs');
const path = require('path');

const wait = ms => new Promise(r => setTimeout(r, ms));

async function run (win, outDir, stepsFile) {
	fs.mkdirSync(outDir, { recursive: true });
	win.setContentSize(1440, 900);
	const wc = win.webContents;
	const logs = [];
	wc.on('console-message', (e, level, message) => { if (level >= 2) logs.push(message); });
	const js = code => wc.executeJavaScript(code, true);
	const shot = async name => {
		const img = await wc.capturePage();
		fs.writeFileSync(path.join(outDir, name + '.png'), img.toPNG());
	};
	// wait for the editor (the VM is reachable through the React tree)
	for (let i = 0; i < 120; i++) {
		const ok = await js(`!!document.querySelector('[class*="menu-bar_main-menu"]') && !!document.querySelector('.blocklyWorkspace')`).catch(() => false);
		if (ok) break;
		await wait(500);
	}
	await wait(2500);
	await js(`window.__pbvm = (() => {
		const el = document.querySelector('[class*="stage_stage_"]') || document.body;
		const key = Object.keys(el).find(k => k.startsWith('__reactInternalInstance') || k.startsWith('__reactFiber'));
		let f = el[key];
		while (f) { const p = f.memoizedProps; if (p && p.vm && p.vm.runtime) return p.vm; f = f.return; }
		return null;
	})(); !!window.__pbvm`);
	// {{ROOT}} in a steps file is the project folder (forward slashes), so steps work on any PC
	const root = path.resolve(__dirname, '..').replace(/\\/g, '/');
	const steps = stepsFile ? JSON.parse(fs.readFileSync(stepsFile, 'utf8').split('{{ROOT}}').join(root)) : [
		{ shot: '01_editor' }
	];
	for (const s of steps) {
		try {
			if (s.js) { const r = await js(s.js); if (s.print) logs.push(`${s.print}: ${JSON.stringify(r)}`); }
			if (s.click) await js(`(() => { const els = [...document.querySelectorAll(${JSON.stringify(s.sel || '*')})].filter(e => e.textContent.trim() === ${JSON.stringify(s.click)}); const e = els[els.length - 1]; if (e) { e.click(); return true; } return false; })()`);
			if (s.clickHas) await js(`(() => { const els = [...document.querySelectorAll(${JSON.stringify(s.sel || '*')})].filter(e => e.textContent.includes(${JSON.stringify(s.clickHas)}) && e.children.length < 4); const e = els[els.length - 1]; if (e) { e.click(); return true; } return false; })()`);
			if (s.wait) await wait(s.wait);
			if (s.shot) await shot(s.shot);
		} catch (e) { logs.push(`step failed ${JSON.stringify(s)}: ${e.message}`); }
	}
	fs.writeFileSync(path.join(outDir, 'console.txt'), logs.join('\n'));
}

module.exports = { run };
