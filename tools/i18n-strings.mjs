import fs from 'node:fs';

const file = 'js/app.js';
let s = fs.readFileSync(file, 'utf8');
const before = s;

const pairs = [
  ["`${fmtNum(all.length)} vídeos`", "`${fmtNum(all.length)} ${isEN() ? 'videos' : 'vídeos'}`"],
  ['<span class="lbl">modelo</span>', '<span class="lbl">${isEN() ? \'model\' : \'modelo\'}</span>'],
  ['aria-label="${esc(m.name)}, ${m.count} vídeos"', 'aria-label="${esc(m.name)}, ${m.count} ${isEN() ? \'videos\' : \'vídeos\'}"'],
  ['${fmtNum(state.items.length)} vídeos · ${fmtNum(totalMin)} min de catálogo',
   '${fmtNum(state.items.length)} ${isEN() ? \'videos\' : \'vídeos\'} · ${fmtNum(totalMin)} ${isEN() ? \'min of catalog\' : \'min de catálogo\'}'],
  ['`${fmtNum(items.length)} vídeos carregados`', '`${fmtNum(items.length)} ${isEN() ? \'videos loaded\' : \'vídeos carregados\'}`'],
];

for (const [from, to] of pairs) {
  if (!s.includes(from)) { console.log('! não achou:', from.slice(0, 48)); continue; }
  s = s.split(from).join(to);
  console.log('ok:', from.slice(0, 42));
}

/* card hover: "N min restantes" */
s = s.replace(/`\$\{(\w+)\} min restantes`/g, "`${$1} ${isEN() ? 'min left' : 'min restantes'}`");
s = s.replace(/' min restantes'/g, "isEN() ? ' min left' : ' min restantes'");

fs.writeFileSync(file, s);
console.log('alterado:', s !== before);
