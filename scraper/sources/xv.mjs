/* fonte: xvideosputaria.com — WordPress REST + player choramais (HLS) */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  UA, CACHE, THUMBS, DATA, get, getText, pool, readJSON, writeJSON,
  decode, stripTags, sleep, saveCatalog, cleanText,
  saneDuration, titleOK, dedupe, MAX_THUMB_BYTES,
} from '../lib.mjs';

const SITE = 'https://xvideosputaria.com';
const API = `${SITE}/wp-json/wp/v2`;
const HLS = 'https://choramais.com/hls';
const PER_PAGE = 100;

const HEAD = { 'user-agent': UA, referer: `${SITE}/`, accept: 'text/html,*/*' };

const DIR = path.join(CACHE, 'xv');
const F_META = path.join(DIR, 'meta.json');
const F_STREAM = path.join(DIR, 'streams.json');
const F_DUR = path.join(DIR, 'durations.json');
const F_DEAD = path.join(DIR, 'dead.json');
const THUMB_DIR = path.join(THUMBS, 'xv');

const MEDIA_HEAD = { 'user-agent': UA, referer: `${SITE}/`, origin: 'https://xxx.choramais.com' };

export const key = 'xv';
export const label = 'Xvideos Putaria';

async function categories() {
  const raw = await getText(`${API}/categories?per_page=100&_fields=id,name,slug,count`);
  if (!raw) return [];
  return JSON.parse(raw).map((c) => ({ id: c.id, name: decode(c.name), slug: c.slug, count: c.count }));
}

function mapPost(post, catMap) {
  const media = post._embedded?.['wp:featuredmedia']?.[0];
  const terms = post._embedded?.['wp:term'] || [];
  const genres = terms[0]?.map((t) => decode(t.name))
    || post.categories?.map((id) => catMap.get(id)).filter(Boolean)
    || [];

  return {
    id: String(post.id),
    title: stripTags(post.title?.rendered),
    desc: stripTags(post.excerpt?.rendered || post.content?.rendered || '').slice(0, 320),
    date: post.date,
    link: post.link,
    thumbUrl: media?.source_url || null,
    genres: [...new Set(genres)].slice(0, 5),
    models: [...new Set(terms[2]?.map((t) => decode(t.name)) || [])].slice(0, 6),
    tags: [...new Set(terms[1]?.map((t) => decode(t.name)) || [])].slice(0, 8),
  };
}

async function phaseMeta(pagesWanted) {
  const maxPage = pagesWanted === Infinity ? 1000 : pagesWanted;

  /* retoma de um meta já existente (o arquivo só é regravado ao final) */
  const cached = await readJSON(F_META, []);
  const items = Array.isArray(cached) ? cached : [];
  const seen = new Set(items.map((it) => it.id));
  const startPage = items.length ? Math.floor(items.length / PER_PAGE) + 1 : 1;

  const cats = await categories();
  const catMap = new Map(cats.map((c) => [c.id, c.name]));
  console.log(`  categorias: ${cats.length}${items.length ? ` · retomando da página ${startPage} com ${items.length} posts` : ''}`);

  let lastPage = startPage - 1;
  for (let p = startPage; p <= maxPage; p++) {
    const raw = await getText(`${API}/posts?per_page=${PER_PAGE}&page=${p}&_embed=1&orderby=date&order=desc`, HEAD);
    if (!raw) break;
    let posts;
    try { posts = JSON.parse(raw); } catch { break; }
    if (!Array.isArray(posts) || !posts.length) break;

    for (const post of posts) {
      const item = mapPost(post, catMap);
      if (!item.title || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
    lastPage = p;

    if (p % 10 === 0 || posts.length < PER_PAGE) {
      process.stdout.write(`\r  metadados: página ${p} · ${items.length} posts   `);
    }
    if (posts.length < PER_PAGE) break;
    await sleep(120);
  }
  process.stdout.write('\n');
  console.log(`  páginas lidas: até ${lastPage}`);
  await writeJSON(F_META, items);
  return items;
}

async function phaseStreams(items) {
  const cache = await readJSON(F_STREAM, {});
  /* '' = página já checada e sem player (evita re-requisição a cada run) */
  const pending = items.filter((it) => cache[it.id] === undefined || cache[it.id] === null);
  if (!pending.length) {
    console.log(`  streams: ${items.length} em cache`);
    return cache;
  }

  let sinceSave = 0;
  const save = async () => { await writeJSON(F_STREAM, cache); sinceSave = 0; };

  await pool(pending, 14, async (it) => {
    const html = await getText(it.link, HEAD);
    if (!html) { cache[it.id] = ''; return; }

    const player = /video-player-d\.php\?id=([0-9a-f-]{36})/i.exec(html);
    const alt = /choramais\.com\/play\.php\?id=([0-9a-f-]{36})/i.exec(html);

    if (player) cache[it.id] = player[1];
    else if (alt) cache[it.id] = `mp4:https://vazounudes.net/vids/${alt[1]}/play_480p.mp4`;
    else cache[it.id] = '';

    if (++sinceSave >= 500) await save();
  }, 'streams');

  await save();
  console.log(`  streams ok: ${Object.values(cache).filter(Boolean).length}`);
  return cache;
}

async function phaseThumbs(items) {
  const todo = [];
  for (const it of items) {
    if (!it.thumbUrl) continue;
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

async function phaseDuration(streams) {
  const cache = await readJSON(F_DUR, {});
  const dead = await readJSON(F_DEAD, {});
  const pending = Object.entries(streams).filter(([, uuid]) => uuid && !cache[uuid] && !dead[uuid]);
  if (!pending.length) {
    console.log(`  durações em cache: ${Object.keys(cache).length}`);
    return cache;
  }

  let sinceSave = 0;
  const save = async () => { await writeJSON(F_DUR, cache); sinceSave = 0; };

  await pool(pending, 12, async ([, uuid]) => {
    const media = await getText(`${HLS}/${uuid}/480p/video.m3u8`, MEDIA_HEAD);
    if (!media) return;
    let total = 0;
    for (const m of media.matchAll(/#EXTINF:\s*([\d.]+)/g)) total += parseFloat(m[1]);
    if (total > 0) cache[uuid] = Math.round(total);
    if (++sinceSave >= 500) await save();
  }, 'durações');

  await save();
  return cache;
}

/* confere quem ficou sem duração: tenta o master e registra stream morto */
async function phaseDead(streams) {
  const durations = await readJSON(F_DUR, {});
  const dead = await readJSON(F_DEAD, {});
  const pending = Object.entries(streams)
    .filter(([, uuid]) => uuid && !String(uuid).startsWith('mp4:') && !durations[uuid] && !dead[uuid]);
  if (!pending.length) {
    console.log(`  streams mortos em cache: ${Object.keys(dead).length}`);
    return dead;
  }

  let sinceSave = 0;
  const save = async () => {
    await writeJSON(F_DEAD, dead);
    await writeJSON(F_DUR, durations);
    sinceSave = 0;
  };

  await pool(pending, 12, async ([, uuid]) => {
    const masterUrl = `${HLS}/${uuid}/playlist.m3u8`;
    const master = await getText(masterUrl, MEDIA_HEAD);
    if (!master) { dead[uuid] = 'sem-resposta'; return; }
    if (!master.startsWith('#EXTM3U')) { dead[uuid] = 'invalido'; return; }

    const variant = master.split('\n').find((l) => l && !l.startsWith('#'));
    const media = variant
      ? await getText(new URL(variant.trim(), masterUrl).href, MEDIA_HEAD)
      : master;
    if (!media) { dead[uuid] = 'sem-variante'; return; }

    let total = 0;
    for (const m of media.matchAll(/#EXTINF:\s*([\d.]+)/g)) total += parseFloat(m[1]);
    if (total > 0) { durations[uuid] = Math.round(total); delete dead[uuid]; }
    else dead[uuid] = 'sem-duracao';
    if (++sinceSave >= 400) await save();
  }, 'streams mortos');

  await save();
  return dead;
}

/* capas acima de ~200KB: tenta uma variante menor do srcset da página */
async function phaseShrinkThumbs(items) {
  const big = [];
  for (const it of items) {
    try {
      const st = await fs.stat(path.join(THUMB_DIR, `${it.id}.jpg`));
      if (st.size > MAX_THUMB_BYTES) big.push(it);
    } catch {}
  }
  if (!big.length) return 0;
  console.log(`  capas >200KB: ${big.length}`);

  let fixed = 0;
  await pool(big, 4, async (it) => {
    const html = await getText(it.link, HEAD);
    if (!html) return;
    const og = /og:image[^>]*content="([^"]+)"/i.exec(html)?.[1];
    if (!og) return;
    const ogClean = decode(og).split('?')[0];
    const stem = ogClean.replace(/\.(?:jpe?g|png|webp)$/i, '').replace(/-scaled$/i, '');
    if (!stem) return;

    /* variantes redimensionadas que o WordPress gerou para esta imagem */
    const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const candidates = new Set();
    for (const m of html.matchAll(new RegExp(`${escaped}-\\d+x\\d+\\.(?:jpe?g|png|webp)`, 'gi'))) {
      candidates.add(decode(m[0]));
    }
    /* fallback: tamanhos padrão do tema */
    for (const suffix of ['-273x167.jpg', '-300x169.jpg', '-307x173.jpg']) candidates.add(`${stem}${suffix}`);

    let best = null;
    for (const u of candidates) {
      const r = await get(u, HEAD);
      if (!r) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 800 || buf.length > MAX_THUMB_BYTES) continue;
      if (!best || buf.length < best.length) best = buf;
    }
    if (best) { await fs.writeFile(path.join(THUMB_DIR, `${it.id}.jpg`), best); fixed++; }
  }, 'capas grandes');

  return fixed;
}

export async function build() {
  const meta = await readJSON(F_META, []);
  const streams = await readJSON(F_STREAM, {});
  const durations = await readJSON(F_DUR, {});
  const dead = await readJSON(F_DEAD, {});

  const items = [];
  const skipped = { semStream: 0, semThumb: 0, semTitulo: 0, duracaoInvalida: 0 };
  let flaggedDead = 0;

  for (const it of meta) {
    const uuid = streams[it.id];
    if (!uuid) { skipped.semStream++; continue; }

    const title = cleanText(it.title);
    if (!titleOK(title)) { skipped.semTitulo++; continue; }

    try { await fs.access(path.join(THUMB_DIR, `${it.id}.jpg`)); } catch { skipped.semThumb++; continue; }

    const rawDur = durations[uuid];
    const duration = saneDuration(rawDur);
    if (rawDur && !duration) skipped.duracaoInvalida++;

    const genres = (it.genres || []).filter(Boolean);
    const item = {
      id: `${key}-${it.id}`,
      source: key,
      title,
      desc: cleanText(it.desc).slice(0, 320),
      date: it.date,
      link: it.link,
      thumb: `assets/thumbs/${key}/${it.id}.jpg`,
      duration,
      genres,
      models: it.models || [],
      tags: it.tags || [],
      primary: genres[0] || 'Geral',
      play: streams[it.id].startsWith('mp4:') ? streams[it.id].slice(4) : `/hls/${uuid}/playlist.m3u8`,
    };
    if (dead[uuid]) { flaggedDead++; continue; }
    items.push(item);
  }

  const { items: uniq, duplicates } = dedupe(items);
  return saveCatalog(key, uniq, {
    label,
    site: SITE,
    skipped,
    duplicates,
    streamsMortos: flaggedDead,
  });
}

export async function run({ pages, withDuration }) {
  await fs.mkdir(DIR, { recursive: true });
  await fs.mkdir(THUMB_DIR, { recursive: true });

  const meta = await phaseMeta(pages);
  console.log(`  metadados: ${meta.length}`);
  const streams = await phaseStreams(meta);
  await phaseThumbs(meta);
  const fixed = await phaseShrinkThumbs(meta);
  if (fixed) console.log(`  capas reduzidas: ${fixed}`);
  if (withDuration) {
    await phaseDuration(streams);
    await phaseDead(streams);
  }
  return build();
}
