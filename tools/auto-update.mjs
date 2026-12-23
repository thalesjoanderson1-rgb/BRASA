#!/usr/bin/env node
/**
 * BRASA — atualização automática do catálogo.
 *
 * para cada fonte: apaga só o cache de LISTAGEM (para enxergar vídeo novo),
 * roda o scraper (o resto — detalhes, plays, capas — continua em cache e só
 * processa o que é novo) e, no fim, regenera manifesto e índice.
 *
 * uso:  node tools/auto-update.mjs
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = path.join(ROOT, '.cache');

const run = (cmd, args) => new Promise((resolve) => {
  const p = spawn(cmd, args, { cwd: ROOT, stdio: 'inherit', shell: false });
  p.on('close', (code) => resolve(code || 0));
});

/* arquivo de listagem que precisa ser descartado para pegar novidade */
const SOURCES = [
  { key: 'xv', drop: ['xv/meta.json'] },
  { key: 'clube', drop: ['clube/list.json'] },
  { key: 'hotperis', drop: ['hotperis/meta.json'] },
  { key: 'xamadores', drop: ['xamadores/meta.json'] },
  { key: 'xsafadas', drop: ['xsafadas/meta.json'] },
  { key: 'mixputaria', drop: ['mixputaria/meta.json'] },
  { key: 'mulherpelada', drop: ['mulherpelada/meta.json'] },
  { key: 'pornobengala', drop: ['pornobengala/meta.json'] },
  { key: 'eromeporn', drop: ['eromeporn/meta.json'] },
  { key: 'buceteiro', drop: ['buceteiro/list.json'] },
  { key: 'tubepussy', drop: ['tubepussy/list.json'] },
  { key: 'xvideosonly', drop: ['xvideosonly/list.json'] },
  { key: 'vazounudes', drop: ['vazounudes/meta.json'] },
];

const only = process.argv[2] && process.argv[2] !== '--all' ? [process.argv[2]] : null;

async function main() {
  const started = Date.now();
  console.log(`\n[auto-update] ${new Date().toLocaleString('pt-BR')}`);

  for (const src of SOURCES) {
    if (only && !only.includes(src.key)) continue;

    for (const rel of src.drop) {
      const file = path.join(CACHE, rel);
      try {
        await fs.unlink(file);
        console.log(`  ↻ ${src.key}: cache de listagem descartado`);
      } catch { /* já não existia */ }
    }

    console.log(`  → ${src.key}`);
    const code = await run(process.execPath, ['scraper/scrape.mjs', '--source', src.key, '--all']);
    if (code !== 0) console.log(`  ! ${src.key} falhou (código ${code}) — segue para o próximo`);
  }

  console.log('  → manifesto + índice');
  await run(process.execPath, ['tools/sources.mjs']);
  await run(process.execPath, ['tools/organize.mjs']);

  const mins = Math.round((Date.now() - started) / 60000);
  console.log(`[auto-update] fim · ${mins} min\n`);
}

main().catch((e) => { console.error(e); process.exit(1); });
