/* fonte: fansporno.com — OnlyFans / Privacy brasileiros (HLS assinado, resolvido no app pelo proxy local) */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  UA, CACHE, THUMBS, get, getText, pool, readJSON, writeJSON,
  decode, stripTags, sleep, saveCatalog, cleanText,
  saneDuration, titleOK, dedupe, MAX_THUMB_BYTES,
} from '../lib.mjs';

const SITE = 'https://fansporno.com';
const HEAD = { 'user-agent': UA, referer: `${SITE}/`, accept: 'text/html,*/*' };

const DIR = path.join(CACHE, 'fansporno');
const F_LIST = path.join(DIR, 'list.json');
const F_DETAIL = path.join(DIR, 'detail.json');
const F_DEAD = path.join(DIR, 'dead.json');
const THUMB_DIR = path.join(THUMBS, 'fansporno');

export const key = 'fansporno';
export const label = 'Fans Porno';

const PRETTY = {
  onlyfans: 'OnlyFans',
  privacy: 'Privacy',
  'vazou-na-net': 'Vazou na Net',
  'caiu-na-net': 'Caiu na Net',
  'porno-brasileiro': 'Brasileiro',
  'onlyfans-brasileiro': 'OnlyFans',
};

const pretty = (slug) => PRETTY[slug] || slug.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

const parseClock = (t) => {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(t || '').trim());
  if (!m) return 0;
  return m[3] ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) : (+m[1]) * 60 + (+m[2]);
};

const isoDuration = (s) => {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(String(s || ''));
  if (!m) return 0;
  return (+(m[1] || 0)) * 3600 + (+(m[2] || 0)) * 60 + (+(m[3] || 0));
};

/* ---------- 1) lista completa (/videos, /videos/2, ...) ---------- */

function parseListing(html) {
  const out = [];
  const chunks = html.split('<div class="video-item').slice(1);
  for (const ch of chunks) {
    const id = /data-video-id="(\d+)"/.exec(ch)?.[1];
    if (!id) continue;
    const href = /href="(https:\/\/fansporno\.com\/videos\/[a-z0-9\-]+)"/i.exec(ch)?.[1] || '';
    const title = stripTags(/class="video-item-title[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(ch)?.[1] || '');
    const img = /<img[^>]+src="(https:\/\/kore\.fansporno\.com\/[^"]+\.(?:jpg|webp))"/i.exec(ch)?.[1] || '';
    const prev = /data-preview="([^"]+\.mp4)"/i.exec(ch)?.[1] || '';
    const dur = /<div[^>]*>\s*(\d{1,2}:\d{2}(?::\d{2})?)\s*<\/div>/.exec(ch)?.[1] || '';
    out.push({ id, href, title, img, prev, dur: parseClock(dur) });
  }
  return out;
}

async function phaseList(pagesWanted) {
  const cached = await readJSON(F_LIST, null);
  if (cached?.length) {
    /* lista já em cache: checa só o topo (novos publicados) e anexa */
    const seen = new Set(cached.map((it) => it.id));
    const fresh = [];
    const maxP = Math.max(1, pagesWanted === Infinity ? 4 : pagesWanted);
    let stop = false;
    for (let p = 1; p <= maxP && !stop; p++) {
      const url = p === 1 ? `${SITE}/videos` : `${SITE}/videos/${p}`;
      const html = await getText(url, HEAD);
      if (!html) break;
      const got = parseListing(html);
      if (!got.length) break;
      let novos = 0;
      for (const it of got) {
        if (seen.has(it.id)) continue;
        seen.add(it.id);
        fresh.push(it);
        novos++;
      }
      if (!novos) stop = true;
      await sleep(120);
    }
    if (fresh.length) {
      const all = [...fresh, ...cached];
      await writeJSON(F_LIST, all);
      console.log(`  lista: ${all.length} (${fresh.length} novos)`);
      return all;
    }
    console.log(`  lista em cache: ${cached.length} (sem novidade)`);
    return cached;
  }

  const all = [];
  const seen = new Set();
  const maxPage = pagesWanted === Infinity ? 400 : pagesWanted;

  for (let p = 1; p <= maxPage; p++) {
    const url = p === 1 ? `${SITE}/videos` : `${SITE}/videos/${p}`;
    const html = await getText(url, HEAD);
    if (!html) break;
    const got = parseListing(html);
    if (!got.length) break;

    for (const it of got) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      all.push(it);
    }

    process.stdout.write(`\r  lista: página ${p} · ${all.length} vídeos   `);
    if (p % 5 === 0) await writeJSON(F_LIST, all);
    await sleep(120);
    if (got.length < 20) break;
  }

  process.stdout.write('\n');
  await writeJSON(F_LIST, all);
  return all;
}

/* ---------- 2) página do vídeo (shortId, descrição, categorias, data) ---------- */

function parseDetail(html) {
  const detail = { done: true };

  for (const m of html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    let j;
    try { j = JSON.parse(m[1]); } catch { continue; }
    const list = Array.isArray(j) ? j : [j];
    for (const x of list) {
      if (x['@type'] === 'VideoObject') {
        detail.title = decode(stripTags(x.name || ''));
        detail.desc = cleanText(decode(stripTags(x.description || ''))).slice(0, 400);
        detail.date = x.uploadDate || '';
        detail.duration = isoDuration(x.duration);
        detail.poster = x.thumbnailUrl || '';
        const short = /\/videos\/([A-Za-z0-9]+)\/embed/.exec(x.embedUrl || '')?.[1];
        if (short) detail.shortId = short;
      }
    }
  }

  const catSlugs = new Set();
  const tagSlugs = new Set();
  for (const m of html.matchAll(/<a href="https:\/\/fansporno\.com\/(categorias|tags)\/([^"]+)" rel="tag"/g)) {
    (m[1] === 'categorias' ? catSlugs : tagSlugs).add(m[2]);
  }
  detail.genres = [...catSlugs].map(pretty);
  detail.tags = [...tagSlugs].map((t) => pretty(t).toLowerCase());

  return detail.shortId ? detail : null;
}

async function phaseDetail(list) {
  const cache = await readJSON(F_DETAIL, {});
  const pending = list.filter((it) => !cache[it.id]?.shortId);
  console.log(`  detalhes faltando: ${pending.length}`);

  let since = 0;
  await pool(pending, 4, async (it) => {
    const html = await getText(it.href, HEAD);
    if (!html) return;
    const d = parseDetail(html);
    if (!d) return;
    cache[it.id] = d;
    if (++since >= 150) { since = 0; await writeJSON(F_DETAIL, cache); }
  }, 'detalhes');

  await writeJSON(F_DETAIL, cache);
  return cache;
}

/* ---------- 3) capas ---------- */

async function phaseThumbs(list, detail) {
  const todo = [];
  for (const it of list) {
    const url = it.img || detail[it.id]?.poster;
    if (!url) continue;
    try { await fs.access(path.join(THUMB_DIR, `${it.id}.jpg`)); } catch { todo.push({ it, url }); }
  }
  console.log(`  capas faltando: ${todo.length}`);

  let oversized = 0;
  await pool(todo, 10, async ({ it, url }) => {
    const r = await get(url, { 'user-agent': UA, referer: `${SITE}/`, accept: 'image/*,*/*' });
    if (!r) return;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 500) return;
    if (buf.length > MAX_THUMB_BYTES) oversized++;
    await fs.writeFile(path.join(THUMB_DIR, `${it.id}.jpg`), buf);
  }, 'capas');
  return { oversized };
}

/* ---------- 4) catálogo ---------- */

export async function build() {
  const list = await readJSON(F_LIST, []);
  const detail = await readJSON(F_DETAIL, {});
  const dead = await readJSON(F_DEAD, {});
  if (!list.length) throw new Error('sem lista em cache — roda sem --build antes');

  const items = [];
  const skipped = { semShort: 0, semTitulo: 0, semThumb: 0, semCapa: 0 };

  for (const it of list) {
    if (dead[it.id]) { skipped.semCapa++; continue; }
    const d = detail[it.id];
    if (!d?.shortId) { skipped.semShort++; continue; }

    const title = cleanText(it.title || d.title || '');
    if (!titleOK(title)) { skipped.semTitulo++; continue; }

    try { await fs.access(path.join(THUMB_DIR, `${it.id}.jpg`)); } catch { skipped.semThumb++; continue; }

    const genres = (d.genres || []).filter(Boolean);
    const primary = genres.find((g) => /OnlyFans|Privacy/i.test(g)) || genres[0] || 'OnlyFans';

    items.push({
      id: `${key}-${it.id}`,
      source: key,
      title,
      desc: d.desc || '',
      date: d.date || '',
      link: it.href,
      thumb: `assets/thumbs/${key}/${it.id}.jpg`,
      duration: saneDuration(d.duration || it.dur) || 0,
      genres: genres.length ? genres.slice(0, 5) : [primary],
      models: [],
      tags: (d.tags || []).slice(0, 6),
      primary,
      play: `/fp/${d.shortId}/index.m3u8`,
      streamId: '',
    });
  }

  const { items: uniq, duplicates } = dedupe(items);
  return saveCatalog(key, uniq, { label, site: SITE, skipped, duplicates });
}

export async function run({ pages, withDuration }) {
  await fs.mkdir(DIR, { recursive: true });
  await fs.mkdir(THUMB_DIR, { recursive: true });

  const list = await phaseList(pages);
  console.log(`  listados: ${list.length}`);

  const detail = await phaseDetail(list);
  const thumbs = await phaseThumbs(list, detail);
  if (thumbs.oversized) console.log(`  capas >200KB: ${thumbs.oversized}`);

  return build();
}
