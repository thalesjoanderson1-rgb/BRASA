#!/usr/bin/env node
/**
 * BRASA — pacote offline para o APK.
 * copia os N mais recentes das fontes que tocam SEM proxy e gera data/offline.json
 * dentro de www/ (vai empacotado no APK).
 *
 * uso: node tools/make-offline.mjs [qtdPorFonte]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WWW = path.join(ROOT, 'www');
const THUMBS_OUT = path.join(WWW, 'assets', 'offline');

const PER_SOURCE = Number(process.argv[2]) || 300;

/* só fontes cujo play toca direto no aparelho (sem proxy/referer) */
const SOURCES = ['hotperis', 'eromeporn', 'pornobengala', 'vazounudes'];

async function main() {
  await fs.mkdir(THUMBS_OUT, { recursive: true });

  const items = [];
  const stats = {};

  for (const key of SOURCES) {
    let catalog;
    try {
      catalog = JSON.parse(await fs.readFile(path.join(ROOT, 'data', `${key}.json`), 'utf8'));
    } catch {
      console.log(`  ! ${key}: sem catálogo`);
      continue;
    }

    const picked = (catalog.items || [])
      .filter((it) => it.play && !/^\/(mp4|hls|px|vazouxx)/.test(it.play))
      .slice(0, PER_SOURCE);

    let copied = 0;

    for (const it of picked) {
      const src = path.join(ROOT, it.thumb || '');
      const file = path.join(THUMBS_OUT, `${it.id}.jpg`);

      try {
        await fs.access(file);
      } catch {
        try {
          await fs.copyFile(src, file);
        } catch {
          continue; /* sem capa: não entra */
        }
      }

      items.push({ ...it, thumb: `assets/offline/${it.id}.jpg` });
      copied++;
    }

    stats[key] = copied;
    console.log(`  ${key.padEnd(12)} ${copied} itens`);
  }

  const out = {
    generated: new Date().toISOString(),
    source: 'offline',
    label: 'Offline',
    count: items.length,
    categories: [...new Set(items.flatMap((i) => i.genres || []))].map((n) => ({ name: n, n: items.filter((i) => (i.genres || []).includes(n)).length })),
    items,
  };

  await fs.mkdir(path.join(WWW, 'data'), { recursive: true });
  await fs.writeFile(path.join(WWW, 'data', 'offline.json'), JSON.stringify(out));

  const mb = (Buffer.byteLength(JSON.stringify(out)) / 1048576).toFixed(1);
  console.log(`\n✓ www/data/offline.json — ${items.length} vídeos · ${mb} MB de JSON`);
}

main().catch((e) => { console.error(e); process.exit(1); });
