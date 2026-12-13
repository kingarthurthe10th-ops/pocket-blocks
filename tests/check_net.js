// Checks what the 3DS network test game saved:  node tests/check_net.js <save.txt> <online|wifi> <direct|block|lossy>
const fs = require('fs');
const [file, mode, kase] = process.argv.slice(2);
const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
const get = k => { const m = new RegExp('(?:^|[\\s=])' + k + '=(\\S*)').exec(text); return m ? m[1] : null; };
const nMsgs = (text.match(/msg=n\d+\/2/g) || []);
const wantLink = mode !== 'online' ? 'local' : kase === 'block' ? 'relay' : 'direct';
const checks = {
  hosted: get('hosted') === 'true', me: get('me') === '1', players: get('players') === '2', name2: get('name2') === 'PCBot',
  link2: get('link2') === wantLink, pingok: get('pingok') === 'true',
  pcMessagesOnce: nMsgs.length === 10 && new Set(nMsgs).size === 10,
  hiFromPc: /msg=hi from pc\/2/.test(text), y2: get('y2') === 'hello', get: /get=web works/.test(text), status: get('status') === '200',
};
const bad = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
console.log(`3DS checks (${mode} ${kase}): ${bad.length ? 'FAIL ' + bad.join(', ') : 'all pass'}  (link2=${get('link2')}, PC messages seen ${nMsgs.length})`);
