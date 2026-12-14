/* fonte: clubeadulto.net — KVS (listagem paginada + MP4 com token) */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  UA, CACHE, THUMBS, get, getText, pool, readJSON, writeJSON,
  decode, stripTags, sleep, saveCatalog, cleanText,
  saneDuration, titleOK, dedupe,
} from '../lib.mjs';

const SITE = 'https://clubeadulto.net';
const HEAD = { 'user-agent': UA, referer: `${SITE}/`, accept: 'text/html,*/*' };

const DIR = path.join(CACHE, 'clube');
const F_LIST = path.join(DIR, 'list.json');
const F_DETAIL = path.join(DIR, 'detail.json');
const THUMB_DIR = path.join(THUMBS, 'clube');

export const key = 'clube';
export const label = 'Clube Adulto';

const mmss = (str) => {
  const p = String(str || '').split(':').map(Number);
  if (p.some(Number.isNaN)) return null;
  return p.length === 2 ? p[0] * 60 + p[1] : p[0] * 3600 + p[1] * 60 + p[2];
};

function parseListing(html) {
  const out = [];
  const blocks = html.split('<div class="item').slice(1);

  for (const raw of blocks) {
    const block = raw.slice(0, 3000);
    const link = /href="(https:\/\/clubeadulto\.net\/[^"?#]+\/)"/.exec(block)?.[1];
    if (!link || /\/(categories|models|search|latest-updates|top-rated|most-popular|quicks|login|signup)\//.test(link)) continue;

    const thumb = /src="(https:\/\/clubeadulto\.net\/contents\/videos_screenshots\/[^"]+\.jpg)"/.exec(block)?.[1]
      || /data-webp="(https:\/\/clubeadulto\.net\/contents\/videos_screenshots\/[^"]+\.jpg)"/.exec(block)?.[1];

    const idFromThumb = thumb && /videos_screenshots\/\d+\/(\d+)\//.exec(thumb)?.[1];
    const idFromFav = /data-fav-video-id="(\d+)"/.exec(block)?.[1];
    const id = idFromThumb || idFromFav;
    if (!id) continue;

    const titleAttr = /title="([^"]*)"/.exec(block)?.[1];
    const strong = /<strong class="title">([\s\S]*?)<\/strong>/.exec(block)?.[1];
    const title = stripTags(titleAttr || strong || '').trim();
    if (!title) continue;

    out.push({
      id,
      link,
      title,
      thumbUrl: thumb ? thumb.replace(/\/1\.jpg$/, '/1.jpg') : null,
      duration: mmss(/class="duration">([\d:]+)</.exec(block)?.[1]),
      hd: /class="is-hd"/.test(block),
    });
  }
  return out;
}

function maxPageOf(html) {
  let max = 1;
  for (const m of html.matchAll(/latest-updates\/(\d+)\//g)) max = Math.max(max, Number(m[1]));
  return max;
}

async function phaseList(pagesWanted) {
  const cache = await readJSON(F_LIST, []);
  if (cache.length) {
    console.log(`  listagem em cache: ${cache.length} vídeos`);
    return cache;
  }

  const first = await getText(`${SITE}/latest-updates/`, HEAD);
  if (!first) throw new Error('listagem não abriu');

  const maxPage = Math.min(pagesWanted === Infinity ? 10000 : pagesWanted, maxPageOf(first));
  console.log(`  páginas de listagem: ${maxPage}`);

  const items = [];
  const seen = new Set();
  const push = (list) => {
    for (const it of list) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      items.push(it);
    }
  };

  push(parseListing(first));

  const rest = Array.from({ length: maxPage - 1 }, (_, i) => i + 2);
  let done = 0;
  await pool(rest, 8, async (p) => {
    const html = await getText(`${SITE}/latest-updates/${p}/`, HEAD);
    if (html) push(parseListing(html));
    if (++done % 50 === 0) {
      process.stdout.write(`\r  listagem: ${done}/${maxPage - 1} páginas · ${items.length} vídeos   `);
      await writeJSON(F_LIST, items);
    }
  });

  process.stdout.write('\n');
  await writeJSON(F_LIST, items);
  return items;
}

function parseDetail(html) {
  const ld = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
    .map((m) => { try { return JSON.parse(m[1]); } catch { return null; } })
    .find((j) => j && j['@type'] === 'VideoObject');

  const genres = [...new Set([...html.matchAll(/href="https:\/\/clubeadulto\.net\/categories\/([^"\/]+)\/"/g)]
    .map((m) => decode(m[1]).replace(/-/g, ' ')))].slice(0, 5);
  const models = [...new Set([...html.matchAll(/href="https:\/\/clubeadulto\.net\/models\/([^"\/]+)\/"/g)]
    .map((m) => decode(m[1]).replace(/-/g, ' ')))].slice(0, 6);

  const date = ld?.uploadDate || null;
  const duration = ld?.duration ? parseISODuration(ld.duration) : null;
  const desc = stripTags(ld?.description || '').slice(0, 320);

  return { genres, models, date, duration, desc };
}

function parseISODuration(iso) {
  const m = /P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(iso);
  if (!m) return null;
  const [, d, h, mi, s] = m;
  const total = (+d || 0) * 86400 + (+h || 0) * 3600 + (+mi || 0) * 60 + (+s || 0);
  return total || null;
}

async function phaseDetail(items) {
  const cache = await readJSON(F_DETAIL, {});
  const pending = items.filter((it) => !cache[it.id]);
  console.log(`  detalhes faltando: ${pending.length}`);

  let sinceSave = 0;
  const save = async () => { await writeJSON(F_DETAIL, cache); sinceSave = 0; };

  await pool(pending, 12, async (it) => {
    const html = await getText(it.link, HEAD);
    cache[it.id] = html ? parseDetail(html) : {};
    if (++sinceSave >= 500) await save();
  }, 'detalhes');

  await save();
  return cache;
}

async function phaseThumbs(items) {
  const todo = [];
  for (const it of items) {
    try { await fs.access(path.join(THUMB_DIR, `${it.id}.jpg`)); } catch { todo.push(it); }
  }
  console.log(`  thumbs faltando: ${todo.length}`);

  await pool(todo, 16, async (it) => {
    const r = await get(it.thumbUrl, HEAD);
    if (!r) return;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 800) return;
    await fs.writeFile(path.join(THUMB_DIR, `${it.id}.jpg`), buf);
  }, 'thumbs');
}

export async function build() {
  const list = await readJSON(F_LIST, []);
  const detail = await readJSON(F_DETAIL, {});

  const items = [];
  const skipped = { semThumb: 0, semTitulo: 0, duracaoInvalida: 0 };

  for (const it of list) {
    const title = cleanText(it.title);
    if (!titleOK(title)) { skipped.semTitulo++; continue; }

    try { await fs.access(path.join(THUMB_DIR, `${it.id}.jpg`)); } catch { skipped.semThumb++; continue; }

    const d = detail[it.id] || {};
    const genres = (d.genres && d.genres.length ? d.genres : ['Amador'])
      .map((g) => String(g).replace(/\b\w/g, (c) => c.toUpperCase()))
      .slice(0, 5);

    const rawDur = d.duration || it.duration;
    const duration = saneDuration(rawDur);
    if (rawDur && !duration) skipped.duracaoInvalida++;

    items.push({
      id: `${key}-${it.id}`,
      source: key,
      title,
      desc: cleanText(d.desc || '').slice(0, 320),
      date: d.date || null,
      link: it.link,
      thumb: `assets/thumbs/${key}/${it.id}.jpg`,
      duration,
      genres,
      models: (d.models || []).filter(Boolean).slice(0, 6),
      tags: [],
      primary: genres[0],
      play: `/mp4?p=${encodeURIComponent(it.link)}`,
    });
  }

  const { items: uniq, duplicates } = dedupe(items);
  return saveCatalog(key, uniq, {
    label,
    site: SITE,
    skipped,
    duplicates,
  });
}

export async function run({ pages, withDuration }) {
  await fs.mkdir(DIR, { recursive: true });
  await fs.mkdir(THUMB_DIR, { recursive: true });

  const list = await phaseList(pages);
  console.log(`  listados: ${list.length}`);

  if (withDuration) await phaseDetail(list);
  await phaseThumbs(list);
  return build();
}
