#!/usr/bin/env node
/* gera data/sources.json — lista dos catálogos disponíveis, pro app carregar sozinho */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data');

const SKIP = new Set(['index.json', 'sources.json']);

async function main() {
  const files = (await fs.readdir(DATA)).filter((f) => f.endsWith('.json') && !SKIP.has(f));

  const sources = [];
  for (const file of files) {
    try {
      const raw = await fs.readFile(path.join(DATA, file), 'utf8');
      const json = JSON.parse(raw);
      if (!Array.isArray(json.items) || !json.items.length) continue;
      sources.push({
        key: json.source || path.basename(file, '.json'),
        label: json.label || json.source || path.basename(file, '.json'),
        file: `data/${file}`,
        count: json.count || json.items.length,
        categories: Array.isArray(json.categories) ? json.categories : [],
        mb: +(Buffer.byteLength(raw) / 1048576).toFixed(2),
      });
    } catch { /* arquivo inválido no meio de scrape */ }
  }

  sources.sort((a, b) => b.count - a.count);

  const out = { generated: new Date().toISOString(), total: sources.reduce((a, s) => a + s.count, 0), sources };
  await fs.writeFile(path.join(DATA, 'sources.json'), JSON.stringify(out, null, 1));

  console.log(`data/sources.json — ${sources.length} fontes, ${out.total} vídeos`);
  for (const s of sources) console.log(`  ${s.key.padEnd(12)} ${String(s.count).padStart(7)}  ${s.mb} MB`);
}

main().catch((e) => { console.error(e); process.exit(1); });
