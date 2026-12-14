import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(ROOT, 'js', 'app.js');
let s = fs.readFileSync(file, 'utf8');

const start = s.indexOf('const srcChips');
if (start < 0) {
  console.log('já limpo');
  process.exit(0);
}

const endMarker = ".join('');";
const j = s.indexOf(endMarker, start);
if (j < 0) {
  console.log('não achei o fim do bloco');
  process.exit(1);
}

let end = j + endMarker.length;
while (s[end] === '\r' || s[end] === '\n') end++;

/* come a indentação da linha e a linha vazia seguinte */
let cutStart = start;
while (cutStart > 0 && (s[cutStart - 1] === ' ' || s[cutStart - 1] === '\t')) cutStart--;

s = s.slice(0, cutStart) + s.slice(end);
fs.writeFileSync(file, s);
console.log('bloco removido · referências restantes:', (s.match(/srcChips/g) || []).length);
