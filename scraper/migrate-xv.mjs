#!/usr/bin/env node
/* migra data/catalog.json (formato antigo, só xvideos) pro layout multi-fonte */

import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA, THUMBS, CACHE, readJSON, writeJSON, ensureDirs } from './lib.mjs';
import * as xv from './sources/xv.mjs';

const OLD = path.join(DATA, 'catalog.json');

async function main() {
  await ensureDirs();

  const old = await readJSON(OLD, null);
  if (!old || !Array.isArray(old.items)) {
    console.error('data/catalog.json não encontrado — nada a migrar');
    process.exit(1);
  }

  const thumbDir = path.join(THUMBS, xv.key);
  const cacheDir = path.join(CACHE, xv.key);
  await fs.mkdir(thumbDir, { recursive: true });
  await fs.mkdir(cacheDir, { recursive: true });

  const meta = [];
  const streams = {};
  const durations = {};
  let moved = 0, missing = 0;

  for (const it of old.items) {
    if (!it.streamId) continue;

    const rawId = String(it.id).replace(/^xv-/, '');
    const target = path.join(thumbDir, `${rawId}.jpg`);

    try {
      await fs.access(target);
    } catch {
      try {
        await fs.rename(path.join(THUMBS, `${rawId}.jpg`), target);
        moved++;
      } catch {
        missing++;
        continue;
      }
    }

    meta.push({
      id: rawId,
      title: it.title,
      desc: it.desc || '',
      date: it.date || null,
      link: it.link,
      thumbUrl: null,
      genres: it.genres || [],
      models: it.models || [],
      tags: it.tags || [],
    });

    streams[rawId] = it.streamId;
    if (it.duration) durations[it.streamId] = it.duration;
  }

  await writeJSON(path.join(cacheDir, 'meta.json'), meta);
  await writeJSON(path.join(cacheDir, 'streams.json'), streams);
  await writeJSON(path.join(cacheDir, 'durations.json'), durations);

  console.log(`migrados: ${meta.length} · thumbs movidas: ${moved} · sem thumb: ${missing}`);
  await xv.build();
}

main().catch((e) => {
  console.error('falhou:', e);
  process.exit(1);
});
