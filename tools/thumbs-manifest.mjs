#!/usr/bin/env node
/* gera o manifesto de miniaturas a partir dos catálogos (id -> caminho da capa original) */
import fs from 'node:fs';

const SOURCES = ['xv', 'clube', 'hotperis', 'tubepussy', 'pornobengala', 'eromeporn', 'xsafadas', 'mixputaria', 'xamadores', 'mulherpelada', 'vazounudes', 'buceteiro', 'xvideosonly', 'fansporno', 'vazadosporno', 'famosasnuas', 'xvideospacks', 'putariaxvideos'];
const out = [];
const seen = new Set();

for (const key of SOURCES) {
  let cat;
  try { cat = JSON.parse(fs.readFileSync(`data/${key}.json`, 'utf8')); } catch { continue; }
  for (const it of cat.items || []) {
    if (!it || !it.id || !it.thumb) continue;
    const id = String(it.id);
    if (seen.has(id)) continue;
    const p = it.thumb.replace(/^\/+/, '');
    if (!/^assets\/thumbs\//.test(p)) continue;
    if (!fs.existsSync(p)) continue;
    seen.add(id);
    out.push([id, p]);
  }
}

fs.mkdirSync('.cache', { recursive: true });
fs.writeFileSync('.cache/thumbs-manifest.json', JSON.stringify(out));
console.log(`manifesto: ${out.length} capas`);
