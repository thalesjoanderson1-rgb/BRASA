#!/usr/bin/env node
/**
 * Gera `data/sources.json` — o manifesto que o app usa (`js/app.js` → `data/sources.json`
 * + `/feed?src={key}`). Lê todos os `data/*.json` de catálogo e mantém a ordem das fontes
 * conhecidas primeiro.
 *
 *   node scraper/manifest.mjs
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA, readJSON, writeJSON } from './lib.mjs';

/* rótulos e ordem de exibição */
const KNOWN = {
  xv: 'Xvideos Putaria',
  clube: 'Clube Adulto',
  hotperis: 'HotPeris',
  eromeporn: 'Erome Porn',
  pornobengala: 'Pornobengala',
  mulherpelada: 'Mulher Pelada',
  vazounudes: 'Vazou Nudes',
  xamadores: 'X Amadores',
  xsafadas: 'X Safadas',
  mixputaria: 'Mix Putaria',
  buceteiro: 'Buceteiro',
  fansporno: 'Fans Porno',
  vazadosporno: 'Vazados Porno',
  famosasnuas: 'Famosas Nuas',
  xvideospacks: 'Xvideos Packs',
  putariaxvideos: 'Putaria Xvideos',
};

const SKIP = new Set(['catalog.json', 'index.json', 'sources.json']);

const files = (await fs.readdir(DATA)).filter((f) => f.endsWith('.json') && !SKIP.has(f));

const sources = [];
for (const file of files) {
  const key = file.replace(/\.json$/, '');
  const cat = await readJSON(path.join(DATA, file), null);
  if (!cat || !Array.isArray(cat.items) || !cat.items.length) continue;
  const bytes = (await fs.stat(path.join(DATA, file))).size;
  sources.push({
    key,
    label: cat.label || KNOWN[key] || key,
    file: `data/${file}`,
    count: cat.items.length,
    mb: Number((bytes / 1048576).toFixed(1)),
    categories: (cat.categories || []).slice(0, 40),
  });
}

const order = Object.keys(KNOWN);
sources.sort((a, b) => {
  const ia = order.indexOf(a.key);
  const ib = order.indexOf(b.key);
  return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
});

const manifest = {
  generated: new Date().toISOString(),
  total: sources.reduce((n, s) => n + s.count, 0),
  sources,
};

await writeJSON(path.join(DATA, 'sources.json'), manifest);
console.log(`✓ data/sources.json — ${sources.length} fontes · ${manifest.total} vídeos`);
for (const s of sources) console.log(`   ${s.key.padEnd(14)} ${String(s.count).padStart(6)}  ${s.mb} MB  ${s.label}`);
