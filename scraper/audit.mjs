#!/usr/bin/env node
/* auditoria de qualidade dos catálogos gerados em data/ */

import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA, THUMBS, ROOT } from './lib.mjs';

const MAX_DUR = 4 * 3600;
const MAX_THUMB = 200 * 1024;

const files = (await fs.readdir(DATA)).filter((f) => f.endsWith('.json') && f !== 'catalog.json' && f !== 'index.json');

for (const file of files.sort()) {
  const source = file.replace(/\.json$/, '');
  let cat;
  try { cat = JSON.parse(await fs.readFile(path.join(DATA, file), 'utf8')); } catch (e) {
    console.log(`\n${source}: JSON inválido (${e.message})`);
    continue;
  }
  const items = cat.items || [];
  const ids = new Set();
  let dupId = 0, noTitle = 0, noPlay = 0, noDur = 0, longDur = 0, noThumb = 0, dead = 0;
  let durSum = 0, durN = 0;

  for (const it of items) {
    if (ids.has(it.id)) dupId++; else ids.add(it.id);
    if (!String(it.title || '').trim()) noTitle++;
    if (!it.play) noPlay++;
    if (!it.duration) noDur++;
    if (it.duration > MAX_DUR) longDur++;
    if (it.duration) { durSum += it.duration; durN++; }
    if (!it.thumb) noThumb++;
    if (it.dead) dead++;
  }

  // thumbs no disco
  const dir = path.join(THUMBS, source);
  let thumbFiles = [];
  try { thumbFiles = await fs.readdir(dir); } catch {}
  const jpgs = thumbFiles.filter((f) => f.toLowerCase().endsWith('.jpg'));
  let big = 0, bigBytes = 0, totalBytes = 0;
  for (const f of jpgs) {
    const st = await fs.stat(path.join(dir, f));
    totalBytes += st.size;
    if (st.size > MAX_THUMB) { big++; bigBytes += st.size; }
  }
  const have = new Set(jpgs.map((f) => f.replace(/\.jpg$/i, '')));
  let missingFile = 0;
  for (const it of items) {
    const raw = String(it.id).replace(new RegExp(`^${source}-`), '');
    if (!have.has(raw)) missingFile++;
  }

  const pct = (n) => items.length ? ((n / items.length) * 100).toFixed(2) + '%' : '—';
  console.log(`\n=== ${source} — ${items.length} itens (catálogo diz ${cat.count}) ===`);
  console.log(`  id duplicado ....... ${dupId}`);
  console.log(`  título vazio ....... ${noTitle} (${pct(noTitle)})`);
  console.log(`  play faltando ...... ${noPlay} (${pct(noPlay)})`);
  console.log(`  sem duração ........ ${noDur} (${pct(noDur)})`);
  console.log(`  duração > 4h ....... ${longDur}`);
  console.log(`  duração média ...... ${durN ? Math.round(durSum / durN / 60) + ' min' : '—'}`);
  console.log(`  stream morto ....... ${dead}`);
  console.log(`  sem campo thumb .... ${noThumb}`);
  console.log(`  thumb ausente disco  ${missingFile}`);
  console.log(`  thumbs no disco .... ${jpgs.length} · ${(totalBytes / 1048576).toFixed(1)} MB · >200KB: ${big} (${(bigBytes / 1048576).toFixed(1)} MB)`);
  if (noPlay) console.log(`  exemplo sem play ... ${JSON.stringify(items.find((i) => !i.play)?.id)}`);
  if (cat.skipped) console.log(`  skipped (build) .... ${JSON.stringify(cat.skipped)}`);
  if (cat.duplicates) console.log(`  duplicados (build) . ${cat.duplicates}`);
  if (longDur) console.log(`  exemplo dur absurda . ${items.filter((i) => i.duration > MAX_DUR).slice(0, 3).map((i) => `${i.id}=${i.duration}s`).join(', ')}`);
}
