/* remove os nomes dos sites da UI: chips de fonte, tag do sheet e rótulos do Explorar */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const write = (p, s) => fs.writeFileSync(path.join(ROOT, p), s);
let changes = 0;
const sub = (src, from, to, label) => {
  if (!src.includes(from)) { console.log('  ! não achou:', label); return src; }
  changes++;
  console.log('  ✓', label);
  return src.split(from).join(to);
};

/* ---------- app.js ---------- */
let app = read('js/app.js');

app = app.replace(/    const srcChips = \[[\s\S]*?\.join\(''\);\n\n/, '');
console.log(app.includes('srcChips') ? '  ! srcChips ainda presente' : '  ✓ srcChips removido');

app = sub(
  app,
  '      <div class="chips srcs" role="group" aria-label="Fonte">${srcChips}</div>\n',
  '',
  'row de chips de fonte removida'
);

app = app.replace(
  /          <span class="tag"[^>]*>\$\{esc\(state\.sources\[item\.source\] \|\| item\.source\)\}<\/span>\n/,
  ''
);
console.log(app.includes('state.sources[item.source]') ? '  ! tag de fonte ainda presente' : '  ✓ tag de fonte do sheet removida');

/* o filtro por fonte fica inerte (state.src = 'all') */
write('js/app.js', app);

/* ---------- browse.js ---------- */
let br = read('js/browse.js');

br = br.replace(/const SRC_LABEL = \{[^}]*\};/, "const SRC_LABEL = {};");
br = br.replace(/const srcName = \(s\) => SRC_LABEL\[s\] \|\| \(s \? String\(s\) : ''\);/, "const srcName = () => '';");
br = br.replace(/function sourceText\(sources\) \{[\s\S]*?\n  \}/, "function sourceText() { return ''; }");
br = br.replace(/function sourcesOfItems\(items\) \{[\s\S]*?\n  \}/, "function sourcesOfItems() { return ''; }");
br = br.replace(/\s*· \$\{sourceText\(entry\.sources\)\}/g, '');
br = br.replace(
  /\$\{sourcesOfItems\(items\) \|\| \(entry\.sources \? ` · \$\{sourceText\(entry\.sources\)\}` : ''\)\}/,
  "${sourcesOfItems(items)}"
);
write('js/browse.js', br);
console.log('  ✓ browse.js sem rótulos de fonte');

/* versão nova no index para furar cache */
let html = read('index.html');
html = html.replace(/app\.js\?v=\d+/, 'app.js?v=16');
write('index.html', html);

console.log(`\n${changes} substituições em app.js`);
