/* fonte: hotperisvideo.com — WordPress + Bunny Stream (HLS direto, sem ads) */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  UA, CACHE, THUMBS, get, getText, pool, readJSON, writeJSON,
  decode, stripTags, sleep, saveCatalog, cleanText,
  saneDuration, titleOK, dedupe, MAX_THUMB_BYTES,
} from '../lib.mjs';

const SITE = 'https://hotperisvideo.com';
const API = `${SITE}/wp-json/wp/v2`;
const PER_PAGE = 100;

const HEAD = { 'user-agent': UA, referer: `${SITE}/`, accept: 'text/html,*/*' };

const DIR = path.join(CACHE, 'hotperis');
const F_META = path.join(DIR, 'meta.json');
const F_DUR = path.join(DIR, 'durations.json');
const F_DEAD = path.join(DIR, 'dead.json');
const THUMB_DIR = path.join(THUMBS, 'hotperis');

export const key = 'hotperis';
export const label = 'HotPeris';

/* pull zone do Bunny (mesma pra todos os vídeos da library) */
async function pullZone(meta = []) {
  const cached = await readJSON(path.join(DIR, 'zone.json'), null);
  if (cached?.zone) return cached.zone;

  /* usa um guid já conhecido — evita depender de probe em página aleatória */
  let guid = meta.find((it) => it.guid)?.guid;

  for (let i = 0; !guid && i < 3; i++) {
    const probe = await getText(`${SITE}/wp-json/wp/v2/posts?per_page=5&_embed=1`, HEAD);
    guid = probe && guidOf(probe);
    if (!guid) await sleep(800 * (i + 1));
  }
  if (!guid) throw new Error('não achei guid pra descobrir a zona');

  const embed = await getText(`https://player.mediadelivery.net/embed/420031/${guid}`, HEAD);
  const zone = embed && /https:\/\/(vz-[a-z0-9-]+\.b-cdn\.net)\//.exec(embed)?.[1];
  if (!zone) throw new Error('não achei a pull zone do bunny');

  await writeJSON(path.join(DIR, 'zone.json'), { zone, at: new Date().toISOString() });
  return zone;
}

const guidOf = (html) => /mediadelivery\.net\/embed\/\d+\/([0-9a-f-]{36})/i.exec(html)?.[1] || null;

async function phaseMeta(pagesWanted) {
  const cached = await readJSON(F_META, null);
  if (cached?.length) {
    console.log(`  metadados em cache: ${cached.length}`);
    return cached;
  }

  const cats = await getText(`${API}/categories?per_page=100&_fields=id,name`);
  const catMap = new Map((cats ? JSON.parse(cats) : []).map((c) => [c.id, decode(c.name)]));

  const items = [];
  const seen = new Set();
  const maxPage = pagesWanted === Infinity ? 100 : pagesWanted;

  for (let p = 1; p <= maxPage; p++) {
    const raw = await getText(`${API}/posts?per_page=${PER_PAGE}&page=${p}&_embed=1&orderby=date&order=desc`, HEAD);
    if (!raw) break;
    let posts;
    try { posts = JSON.parse(raw); } catch { break; }
    if (!Array.isArray(posts) || !posts.length) break;

    for (const post of posts) {
      const guid = guidOf(post.content?.rendered || '');
      if (!guid) continue;

      const media = post._embedded?.['wp:featuredmedia']?.[0];
      const sizes = media?.media_details?.sizes || {};
      const thumbUrl = sizes.medium?.source_url || sizes.thumbnail?.source_url || media?.source_url || null;

      const genres = (post._embedded?.['wp:term']?.[0] || [])
        .map((t) => decode(t.name))
        .filter((n) => n && n.toLowerCase() !== 'sem categoria');

      if (seen.has(post.id)) continue;
      seen.add(post.id);

      items.push({
        id: String(post.id),
        guid,
        title: stripTags(post.title?.rendered),
        desc: stripTags(post.excerpt?.rendered || '').slice(0, 300),
        date: post.date,
        link: post.link,
        thumbUrl,
        genres: [...new Set(genres)].slice(0, 4),
        models: [],
        tags: [],
      });
    }

    process.stdout.write(`\r  metadados: página ${p} · ${items.length} posts   `);
    if (p % 5 === 0) await writeJSON(F_META, items);
    if (posts.length < PER_PAGE) break;
    await sleep(120);
  }

  process.stdout.write('\n');
  await writeJSON(F_META, items);
  return items;
}

async function phaseThumbs(items) {
  /* posts sem featured media: tenta o og:image da própria página */
  const missing = items.filter((it) => !it.thumbUrl);
  if (missing.length) {
    await pool(missing, 6, async (it) => {
      const html = await getText(it.link, HEAD);
      const og = html && /og:image[^>]*content="([^"]+)"/i.exec(html)?.[1];
      if (og) it.thumbUrl = decode(og);
    }, 'thumbs og');
    await writeJSON(F_META, items);
  }

  const todo = [];
  for (const it of items) {
    if (!it.thumbUrl) continue;
    try { await fs.access(path.join(THUMB_DIR, `${it.id}.jpg`)); } catch { todo.push(it); }
  }
  console.log(`  thumbs faltando: ${todo.length}`);

  let oversized = 0;
  await pool(todo, 14, async (it) => {
    const r = await get(it.thumbUrl, HEAD);
    if (!r) return;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 500) return;
    if (buf.length > MAX_THUMB_BYTES) oversized++;
    await fs.writeFile(path.join(THUMB_DIR, `${it.id}.jpg`), buf);
  }, 'thumbs');
  return { oversized, semUrl: items.filter((it) => !it.thumbUrl).length };
}

async function phaseDuration(items, zone) {
  const cache = await readJSON(F_DUR, {});
  const pending = items.filter((it) => !cache[it.guid]);
  console.log(`  durações faltando: ${pending.length}`);

  let sinceSave = 0;
  const save = async () => { await writeJSON(F_DUR, cache); sinceSave = 0; };

  await pool(pending, 12, async (it) => {
    const base = `https://${zone}/${it.guid}`;
    const master = await getText(`${base}/playlist.m3u8`, {
      'user-agent': UA, origin: 'https://player.mediadelivery.net', referer: 'https://player.mediadelivery.net/',
    });
    if (!master) return;

    const variant = master.split('\n').find((l) => l && !l.startsWith('#'));
    const media = variant ? await getText(new URL(variant.trim(), `${base}/playlist.m3u8`).href, {
      'user-agent': UA, origin: 'https://player.mediadelivery.net', referer: 'https://player.mediadelivery.net/',
    }) : master;

    if (!media) return;
    let total = 0;
    for (const m of media.matchAll(/#EXTINF:\s*([\d.]+)/g)) total += parseFloat(m[1]);
    if (total > 0) cache[it.guid] = Math.round(total);
    if (++sinceSave >= 500) await save();
  }, 'durações');

  await save();
  return cache;
}

/* vídeos listados mas sem HLS no Bunny: stream removido no CDN */
async function phaseDead(items, zone) {
  const durations = await readJSON(F_DUR, {});
  const dead = await readJSON(F_DEAD, {});
  const pending = items.filter((it) => it.guid && !durations[it.guid] && !dead[it.guid]);
  if (!pending.length) {
    console.log(`  streams mortos em cache: ${Object.keys(dead).length}`);
    return dead;
  }
  console.log(`  checando streams mortos: ${pending.length}`);

  let sinceSave = 0;
  const save = async () => {
    await writeJSON(F_DEAD, dead);
    await writeJSON(F_DUR, durations);
    sinceSave = 0;
  };

  await pool(pending, 12, async (it) => {
    const base = `https://${zone}/${it.guid}`;
    const master = await getText(`${base}/playlist.m3u8`, {
      'user-agent': UA, origin: 'https://player.mediadelivery.net', referer: 'https://player.mediadelivery.net/',
    });
    if (!master) { dead[it.guid] = 'sem-resposta'; return; }
    if (!master.startsWith('#EXTM3U')) { dead[it.guid] = 'invalido'; return; }

    const variant = master.split('\n').find((l) => l && !l.startsWith('#'));
    const media = variant
      ? await getText(new URL(variant.trim(), `${base}/playlist.m3u8`).href, {
        'user-agent': UA, origin: 'https://player.mediadelivery.net', referer: 'https://player.mediadelivery.net/',
      })
      : master;
    if (!media) { dead[it.guid] = 'sem-variante'; return; }

    let total = 0;
    for (const m of media.matchAll(/#EXTINF:\s*([\d.]+)/g)) total += parseFloat(m[1]);
    if (total > 0) { durations[it.guid] = Math.round(total); delete dead[it.guid]; }
    else dead[it.guid] = 'sem-duracao';
    if (++sinceSave >= 400) await save();
  }, 'streams mortos');

  await save();
  return dead;
}

export async function build() {
  const meta = await readJSON(F_META, []);
  const durations = await readJSON(F_DUR, {});
  const { zone } = (await readJSON(path.join(DIR, 'zone.json'), {})) || {};
  if (!zone) throw new Error('zona do bunny desconhecida — roda sem --build antes');

  const items = [];
  const skipped = { semThumb: 0, semTitulo: 0, semPlay: 0, duracaoInvalida: 0, semStream: 0 };
  const deadList = await readJSON(F_DEAD, {});
  let streamsMortos = 0;

  for (const it of meta) {
    const title = cleanText(it.title);
    if (!titleOK(title)) { skipped.semTitulo++; continue; }

    try { await fs.access(path.join(THUMB_DIR, `${it.id}.jpg`)); } catch { skipped.semThumb++; continue; }

    if (!it.guid) { skipped.semStream++; continue; }
    if (!zone) { skipped.semPlay++; continue; }

    const rawDur = durations[it.guid];
    const duration = saneDuration(rawDur);
    if (rawDur && !duration) skipped.duracaoInvalida++;

    const genres = (it.genres || []).filter(Boolean).slice(0, 4);
    const finalGenres = genres.length ? genres : ['Amador'];

    const item = {
      id: `${key}-${it.id}`,
      source: key,
      title,
      desc: cleanText(it.desc).slice(0, 300),
      date: it.date,
      link: it.link,
      thumb: `assets/thumbs/${key}/${it.id}.jpg`,
      duration,
      genres: finalGenres,
      models: it.models || [],
      tags: it.tags || [],
      primary: finalGenres[0],
      play: `https://${zone}/${it.guid}/playlist.m3u8`,
    };
    if (deadList[it.guid]) { streamsMortos++; continue; }
    items.push(item);
  }

  const { items: uniq, duplicates } = dedupe(items);
  return saveCatalog(key, uniq, { label, site: SITE, skipped, duplicates, streamsMortos });
}

export async function run({ pages, withDuration }) {
  await fs.mkdir(DIR, { recursive: true });
  await fs.mkdir(THUMB_DIR, { recursive: true });

  const meta = await phaseMeta(pages);
  console.log(`  listados: ${meta.length}`);

  const zone = await pullZone(meta);
  console.log(`  pull zone: ${zone}`);

  const thumbs = await phaseThumbs(meta);
  if (thumbs.oversized) console.log(`  thumbs >200KB: ${thumbs.oversized}`);
  if (withDuration) {
    await phaseDuration(meta, zone);
    await phaseDead(meta, zone);
  }
  return build();
}
