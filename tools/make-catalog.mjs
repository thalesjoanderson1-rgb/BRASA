#!/usr/bin/env node
/**
 * BRASA — catálogo embutido no APK.
 * junta data/*.json num único arquivo comprimido (www/data/catalog.bin)
 * e mantém em www/data/sources.json o manifesto (fontes, contagens, categorias).
 *
 * capas: folhas sprite geradas por tools/make-sheets.py (thumbs-sheets/)
 * copiadas para www/assets/thumbs/. cada thumb vira "assets/thumbs/sheet_NNNN.webp#célula"
 *
 * uso: node tools/make-catalog.mjs
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data');
const WWW_DATA = path.join(ROOT, 'www', 'data');
const THUMBS_OUT = path.join(ROOT, 'www', 'assets', 'thumbs');
const THUMBS_SRC = path.join(ROOT, 'thumbs-sheets');
const THUMBS_MAP = path.join(ROOT, '.cache', 'thumbs-map.json');
const SHEET_SIZE = 100;

const SOURCES = [
  'xv', 'clube', 'hotperis', 'tubepussy', 'pornobengala', 'eromeporn',
  'xsafadas', 'mixputaria', 'xamadores', 'mulherpelada', 'vazounudes',
  'buceteiro', 'xvideosonly', 'fansporno',
  'vazadosporno', 'famosasnuas', 'xvideospacks', 'putariaxvideos',
];

const strip = (v) => (typeof v === 'string' ? v.trim() : '');

async function copySheets() {
  await fsp.rm(THUMBS_OUT, { recursive: true, force: true });
  await fsp.mkdir(THUMBS_OUT, { recursive: true });
  let files = [];
  try { files = await fsp.readdir(THUMBS_SRC); } catch { return 0; }
  let n = 0;
  for (const f of files) {
    if (!f.endsWith('.webp')) continue;
    await fsp.copyFile(path.join(THUMBS_SRC, f), path.join(THUMBS_OUT, f));
    n++;
  }
  return n;
}

async function main() {
  await fsp.mkdir(WWW_DATA, { recursive: true });

  const sheets = await copySheets();
  console.log(`  folhas de capa copiadas: ${sheets}`);

  let map = {};
  try { map = JSON.parse(await fsp.readFile(THUMBS_MAP, 'utf8')); } catch { map = {}; }

  const items = [];
  const counts = {};

  for (const key of SOURCES) {
    let cat;
    try {
      cat = JSON.parse(await fsp.readFile(path.join(DATA, `${key}.json`), 'utf8'));
    } catch {
      console.log(`  ! ${key}: sem catálogo`);
      continue;
    }

    const arr = Array.isArray(cat.items) ? cat.items : [];
    let n = 0;

    for (const it of arr) {
      if (!it || !it.id || !it.title) continue;

      const id = String(it.id);
      const idx = Object.prototype.hasOwnProperty.call(map, id) ? map[id] : -1;
      const thumb = idx >= 0
        ? `assets/thumbs/sheet_${String(Math.floor(idx / SHEET_SIZE)).padStart(4, '0')}.webp#${idx % SHEET_SIZE}`
        : '';

      items.push({
        id,
        source: it.source || key,
        title: strip(it.title),
        desc: strip(it.desc),
        date: it.date || '',
        link: it.link || '',
        thumb,
        duration: Number(it.duration) || 0,
        genres: Array.isArray(it.genres) ? it.genres : [],
        models: Array.isArray(it.models) ? it.models : [],
        tags: Array.isArray(it.tags) ? it.tags : [],
        primary: it.primary || '',
        play: it.play || '',
        streamId: it.streamId || '',
      });
      n++;
    }

    counts[key] = n;
    console.log(`  ${key}: ${n}`);
  }

  const json = JSON.stringify(items);
  const gz = zlib.gzipSync(json, { level: 9 });
  await fsp.writeFile(path.join(WWW_DATA, 'catalog.bin'), gz);

  /* manifesto para o app (fontes + categorias) */
  let manifest = { sources: [] };
  try {
    manifest = JSON.parse(await fsp.readFile(path.join(DATA, 'sources.json'), 'utf8'));
  } catch { /* sem manifesto */ }

  for (const s of manifest.sources || []) {
    if (counts[s.key] != null) s.count = counts[s.key];
  }
  await fsp.writeFile(path.join(WWW_DATA, 'sources.json'), JSON.stringify(manifest));

  /* anúncios também vão embutidos (o app lê data/ads.json local) */
  try {
    await fsp.copyFile(path.join(DATA, 'ads.json'), path.join(WWW_DATA, 'ads.json'));
  } catch { /* sem ads.json */ }

  const mb = (b) => (b / 1048576).toFixed(1);
  console.log(`ok www/data/catalog.bin — ${items.length} vídeos · ${mb(Buffer.byteLength(json))} MB -> ${mb(gz.length)} MB`);
  console.log(`  capas com folha: ${Object.keys(map).length}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
