import fs from 'node:fs';

/* desfaz mojibake latin1 -> utf8 (PS 5.1 leu UTF-8 como ANSI) */
function fix(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const restored = Buffer.from(raw, 'latin1').toString('utf8');
  fs.writeFileSync(file, restored);
  return restored;
}

for (const f of ['js/browse.js', 'explore.html']) {
  const out = fix(f);
  const bad = /Ã|Â|â€/.test(out);
  console.log(f, 'ok:', !bad, '·', out.includes('BRASA'));
  if (bad) {
    const sample = out.slice(0, 160).replace(/\n/g, ' ');
    console.log('  amostra:', sample);
  }
}
