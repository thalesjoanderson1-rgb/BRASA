/* fonte: putariaxvideos.com — OnlyFans / Privacy / CloseFriends (WordPress, post type `video`) */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  UA, CACHE, THUMBS, get, pool, readJSON, writeJSON,
  decode, stripTags, sleep, saveCatalog, cleanText,
  titleOK, dedupe, MAX_THUMB_BYTES,
} from '../lib.mjs';

const SITE = 'https://putariaxvideos.com';
const API = `${SITE}/wp-json/wp/v2`;
const HEAD = { 'user-agent': UA, referer: `${SITE}/`, accept: 'application/json,text/html,*/*' };

const DIR = path.join(CACHE, 'putariaxvideos');
const F_META = path.join(DIR, 'meta.json');
const F_PROBE = path.join(DIR, 'probe.json');
const THUMB_DIR = path.join(THUMBS, 'putariaxvideos');

export const key = 'putariaxvideos';
export const label = 'Putaria Xvideos';

const slugOf = (link) => String(link || '').replace(/\/$/, '').split('/').pop();

async function getJSON(url, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try {
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), 25000);
      const r = await fetch(url, { headers: HEAD, signal: ctl.signal });
      clearTimeout(to);
      if (r.status === 429 || r.status === 503) { await sleep(1200 * (i + 1)); continue; }
      if (!r.ok) return null;
      return await r.json();
    } catch { await sleep(500 * (i + 1)); }
  }
  return null;
}

async function grabMap(tax) {
  const map = {};
  try {
    const arr = await getJSON(`${API}/${tax}?per_page=100&_fields=id,name`);
    for (const t of arr || []) map[t.id] = decode(t.name || '').trim();
  } catch { /* taxonomia ausente */ }
  return map;
}

async function phaseMeta() {
  const cached = await readJSON(F_META, null);
  if (cached?.length) {
    /* já em cache: checa só as páginas mais novas e anexa o que faltar */
    const [cats, tags, perf] = await Promise.all([grabMap('video_category'), grabMap('video_tag'), grabMap('performer')]);
    const seen = new Set(cached.map((it) => it.id));
    const fresh = [];
    let stop = false;
    for (let page = 1; page <= 4 && !stop; page++) {
      const arr = await getJSON(`${API}/video?per_page=100&page=${page}&orderby=date&order=desc`);
      if (!Array.isArray(arr) || !arr.length) break;
      let novos = 0;
      for (const p of arr) {
        if (seen.has(String(p.id))) continue;
        seen.add(String(p.id));
        novos++;
        fresh.push({
          id: String(p.id),
          slug: p.slug || slugOf(p.link),
          title: stripTags(p.title?.rendered || ''),
          desc: cleanText(stripTags(p.content?.rendered || '')).slice(0, 300),
          date: p.date || '',
          link: p.link || '',
          mid: p.featured_media || null,
          genres: [...new Set((p.video_category || []).map((id) => cats[id]).filter(Boolean))].slice(0, 5),
          tags: [...new Set((p.video_tag || []).map((id) => tags[id]).filter(Boolean))].slice(0, 8),
          models: [...new Set((p.performer || []).map((id) => perf[id]).filter(Boolean))].slice(0, 6),
        });
      }
      if (!novos) stop = true;
      await sleep(150);
    }
    if (fresh.length) {
      const all = [...fresh, ...cached];
      await writeJSON(F_META, all);
      console.log(`  meta: ${all.length} (${fresh.length} novos)`);
      return all;
    }
    console.log(`  meta em cache: ${cached.length} (sem novidade)`);
    return cached;
  }

  const [cats, tags, perf] = await Promise.all([grabMap('video_category'), grabMap('video_tag'), grabMap('performer')]);

  const items = [];
  const seen = new Set();
  for (let page = 1; page <= 50; page++) {
    const arr = await getJSON(`${API}/video?per_page=100&page=${page}&orderby=date&order=desc`);
    if (!Array.isArray(arr) || !arr.length) break;
    for (const p of arr) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      items.push({
        id: String(p.id),
        slug: p.slug || slugOf(p.link),
        title: stripTags(p.title?.rendered || ''),
        desc: cleanText(stripTags(p.content?.rendered || '')).slice(0, 300),
        date: p.date || '',
        link: p.link || '',
        mid: p.featured_media || null,
        genres: [...new Set((p.video_category || []).map((id) => cats[id]).filter(Boolean))].slice(0, 5),
        tags: [...new Set((p.video_tag || []).map((id) => tags[id]).filter(Boolean))].slice(0, 8),
        models: [...new Set((p.performer || []).map((id) => perf[id]).filter(Boolean))].slice(0, 6),
      });
    }
    if (arr.length < 100) break;
    await writeJSON(F_META, items);
    await sleep(150);
  }
  await writeJSON(F_META, items);
  return items;
}

async function phaseDetail(items) {
  const pending = items.filter((it) => !it.play);
  console.log(`  play faltando: ${pending.length}`);
  await pool(pending, 6, async (it) => {
    const r = await get(it.link, { 'user-agent': UA, referer: `${SITE}/`, accept: 'text/html,*/*' });
    if (!r) return;
    const h = await r.text();

    const tag = /<video[^>]*\bdata-src=["']([^"']+)["'][^>]*>/i.exec(h);
    const fromTag = tag && /\.(m3u8|mp4)(\?|$)/i.test(tag[1]) && !/preview|_trailer|trailer_/i.test(tag[1]) ? decode(tag[1]) : null;

    const found = [...new Set([...h.matchAll(/https?:\/\/[^"'\s<>\\)]+\.(?:mp4|m3u8)[^"'\s<>\\)]*/gi)].map((m) => m[0]))]
      .filter((u) => !/preview|_trailer|trailer_/i.test(u));
    if (fromTag) it.play = fromTag;
    else if (found.length) it.play = found.find((u) => /\.m3u8/i.test(u)) || found[0];

    const dur = /data-duration=["'](\d{1,2}:\d{2}(?::\d{2})?)["']/i.exec(h)?.[1];
    if (dur && !it.duration) {
      const p = dur.split(':').map(Number);
      it.duration = p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
    }
  }, 'play');
  await writeJSON(F_META, items);
}

async function phaseThumbs(items) {
  /* capas via /media em lote */
  const media = {};
  const mids = [...new Set(items.map((i) => i.mid).filter(Boolean))];
  for (let i = 0; i < mids.length; i += 100) {
    const chunk = mids.slice(i, i + 100);
    const arr = await getJSON(`${API}/media?include=${chunk.join(',')}&per_page=100&_fields=id,source_url,media_details`);
    for (const m of arr || []) {
      const sizes = m.media_details?.sizes || {};
      media[m.id] = sizes.medium?.source_url || sizes.thumbnail?.source_url || m.source_url || null;
    }
  }

  const todo = [];
  for (const it of items) {
    const url = media[it.mid];
    if (!url) continue;
    try { await fs.access(path.join(THUMB_DIR, `${it.id}.jpg`)); } catch { todo.push({ it, url }); }
  }
  console.log(`  capas faltando: ${todo.length}`);

  let big = 0;
  await pool(todo, 10, async ({ it, url }) => {
    const r = await get(url, { 'user-agent': UA, referer: `${SITE}/` });
    if (!r) return;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 500) return;
    if (buf.length > MAX_THUMB_BYTES) big++;
    await fs.writeFile(path.join(THUMB_DIR, `${it.id}.jpg`), buf);
  }, 'capas');
  if (big) console.log(`  capas >200KB: ${big}`);
}

async function phaseProbe(items) {
  const cache = await readJSON(F_PROBE, {});
  const pending = items.filter((it) => !cache[it.play || playOf(it)]);
  console.log(`  probe faltando: ${pending.length}`);
  await pool(pending, 8, async (it) => {
    const url = it.play || playOf(it);
    try {
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), 15000);
      const r = await fetch(url, { headers: { 'user-agent': UA, referer: `${SITE}/`, range: 'bytes=0-512' }, signal: ctl.signal });
      clearTimeout(to);
      if (r.status === 200 || r.status === 206) cache[url] = { ok: true, s: r.status };
    } catch { /* tenta depois */ }
  }, 'probe');
  await writeJSON(F_PROBE, cache);
  return cache;
}

const playOf = (it) => {
  const y = String(it.date || '').slice(0, 4);
  const m = String(it.date || '').slice(5, 7);
  return y && m && it.slug ? `https://cdn2.xxxprimevideos.com/hls/${y}/${m}/${it.slug}/playlist.m3u8` : '';
};

export async function build() {
  const meta = await readJSON(F_META, []);
  const probe = await readJSON(F_PROBE, {});
  if (!meta.length) throw new Error('sem metadados em cache — roda sem --build antes');

  const items = [];
  const skipped = { semPlay: 0, playBloqueado: 0, semThumb: 0, semTitulo: 0 };

  for (const it of meta) {
    const title = cleanText(it.title);
    if (!titleOK(title)) { skipped.semTitulo++; continue; }
    const play = it.play || playOf(it);
    if (!play) { skipped.semPlay++; continue; }
    if (!probe[play]?.ok) { skipped.playBloqueado++; continue; }
    try { await fs.access(path.join(THUMB_DIR, `${it.id}.jpg`)); } catch { skipped.semThumb++; continue; }

    const genres = (it.genres || []).filter(Boolean);
    const finalGenres = genres.length ? genres : ['Amador'];
    items.push({
      id: `${key}-${it.id}`,
      source: key,
      title,
      desc: (it.desc || '').slice(0, 300),
      date: it.date || null,
      link: it.link,
      thumb: `assets/thumbs/${key}/${it.id}.jpg`,
      duration: it.duration || 0,
      genres: finalGenres,
      models: it.models || [],
      tags: it.tags || [],
      primary: finalGenres[0],
      play,
    });
  }

  const { items: uniq, duplicates } = dedupe(items);
  return saveCatalog(key, uniq, { label, site: SITE, skipped, duplicates });
}

export async function run() {
  await fs.mkdir(DIR, { recursive: true });
  await fs.mkdir(THUMB_DIR, { recursive: true });
  const meta = await phaseMeta();
  console.log(`  listados: ${meta.length}`);
  await phaseDetail(meta);
  await phaseThumbs(meta);
  await phaseProbe(meta);
  return build();
}
