/**
 * fonte: xamadores.com — WordPress REST + player clean-tube (vazouxx.com HLS)
 *
 * O wpgen não serve pra este site: o `play` vem pronto no REST (`meta.video_url`)
 * e o CDN (vazouxx.com) recusa 403 qualquer Origin/Referer que não seja o do
 * próprio site, então o probe do wpgen (origin 127.0.0.1:5179) reprovaria 100%.
 * Aqui o probe confere o arquivo em si (manifesto HLS legível) usando o referer
 * do site — e registra se o CDN libera o contexto local.
 *
 * Fases (retomáveis em `.cache/xamadores/`):
 *   maps  → categorias/tags/actors
 *   meta  → posts do REST (`meta.video_url` + `meta.duration` já prontos)
 *   player→ só pros posts sem `meta.video_url`: decodifica o iframe player-x.php
 *   media → capas em lote (`/media?include=`)
 *   probe → manifesto do play (200 + #EXTM3U), nunca inventa duração
 *   thumbs→ baixa `assets/thumbs/xamadores/{id}.jpg`
 *   build → `data/xamadores.json`
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  UA, CACHE, THUMBS, get, getText, pool, readJSON, writeJSON,
  decode, stripTags, sleep, saveCatalog, cleanText,
  saneDuration, titleOK, dedupe, MAX_THUMB_BYTES,
} from '../lib.mjs';

const SITE = 'https://xamadores.com';
const API = `${SITE}/wp-json/wp/v2`;
const PER_PAGE = 100;
const WORKERS = 12;

export const key = 'xamadores';
export const label = 'XAmadores';

const HEAD = {
  'user-agent': UA,
  referer: `${SITE}/`,
  accept: 'application/json,text/html;q=0.9,*/*;q=0.8',
  'accept-language': 'pt-BR,pt;q=0.9,en;q=0.8',
};

const DIR = path.join(CACHE, key);
const F_MAPS = path.join(DIR, 'maps.json');
const F_META = path.join(DIR, 'meta.json');
const F_INFO = path.join(DIR, 'meta.info.json');
const F_MEDIA = path.join(DIR, 'media.json');
const F_PLAYER = path.join(DIR, 'player.json');
const F_PROBE = path.join(DIR, 'probe.json');
const THUMB_DIR = path.join(THUMBS, key);

/* ---------- ritmo por host ---------- */

const pace = new Map();
async function paced(host, gap = 90) {
  const now = Date.now();
  const at = Math.max(now, pace.get(host) || 0);
  pace.set(host, at + gap);
  if (at > now) await sleep(at - now);
}

async function fetchJSON(url) {
  await paced(new URL(url).host);
  const r = await get(url, HEAD);
  if (!r) return null;
  try { return await r.json(); } catch { return null; }
}

/* ---------- mapas de taxonomia ---------- */

async function loadMaps() {
  const cached = await readJSON(F_MAPS, null);
  if (cached?.categories) return cached;

  const grab = async (tax, cap) => {
    const map = {};
    for (let p = 1; p <= cap; p++) {
      const arr = await fetchJSON(`${API}/${tax}?per_page=100&page=${p}&_fields=id,name`);
      if (!Array.isArray(arr) || !arr.length) break;
      for (const t of arr) map[t.id] = decode(t.name || '').trim();
      if (arr.length < 100) break;
    }
    return map;
  };

  const exact = async (tax) => {
    const r = await get(`${API}/${tax}?per_page=1&_fields=id`, HEAD);
    return Number(r?.headers.get('x-wp-total')) || 0;
  };

  const [cats, tags] = [await exact('categories'), await exact('tags')];
  const out = {
    categories: await grab('categories', Math.max(1, Math.ceil(cats / 100))),
    tags: await grab('tags', Math.max(1, Math.ceil(tags / 100))),
    actors: await grab('actors', 20),
    at: new Date().toISOString(),
  };
  await writeJSON(F_MAPS, out);
  console.log(`  taxonomias: ${Object.keys(out.categories).length} categorias · ${Object.keys(out.tags).length} tags · ${Object.keys(out.actors).length} modelos`);
  return out;
}

/* ---------- play ---------- */

/* prévias/trailers nunca entram */
const REJECT = /(trailer|preview|_preview|\/preview)/i;
const isMedia = (u = '') => /^https?:\/\//i.test(u) && /\.(mp4|m3u8)(\?|#|$)/i.test(u);
const usable = (u) => !!u && isMedia(u) && !REJECT.test(u) && !/^blob:/i.test(u);

/* maior arquivo primeiro: mp4 em qualidade alta; HLS depois */
function pickPlay(urls) {
  const list = [...new Set(urls.filter(usable))];
  if (!list.length) return null;
  const res = (u) => {
    const m = /(?:^|[^0-9])(2160|1440|1080|720|480|360|240)p?/i.exec(u);
    return m ? Number(m[1]) : 0;
  };
  const mp4 = list.filter((u) => /\.mp4(\?|#|$)/i.test(u)).sort((a, b) => res(b) - res(a));
  if (mp4.length) return mp4[0];
  return list[0];
}

function playerSources(html) {
  const out = [];
  /* clean-tube: iframe src="player-x.php?q=<base64 do <video>…>" */
  for (const m of html.matchAll(/[?&](?:q|src|data|v)=("?)([A-Za-z0-9+/=_-]{60,})\1/g)) {
    const raw = m[2];
    if (/^https?:/i.test(raw)) continue;
    let dec = '';
    try {
      dec = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    } catch { continue; }
    if (!/https?:\/\//i.test(dec)) continue;
    for (const u of dec.match(/https?:\/\/[^"'\s<>]+/gi) || []) out.push(u);
  }
  /* player embutido direto / JSON do tema */
  for (const m of html.matchAll(/"?(?:src|file|source|contentUrl)"?\s*[:=]\s*"([^"]+\.(?:mp4|m3u8)[^"]*)"/gi)) {
    out.push(m[1].replace(/\\\//g, '/'));
  }
  return out
    .map((u) => decode(String(u).replace(/\\\//g, '/')))
    .filter(usable);
}

/* ---------- fase: metadados ---------- */

async function phaseMeta(pagesWanted) {
  const maps = await loadMaps();
  const cached = await readJSON(F_META, []);
  const items = Array.isArray(cached) ? cached : [];
  const seen = new Set(items.map((it) => it.id));
  const info = await readJSON(F_INFO, {});
  const done = new Set(info.pages || []);

  const fields = 'id,date,link,title,excerpt,categories,tags,featured_media,meta,actors';
  const pageUrl = (p) => `${API}/posts?per_page=${PER_PAGE}&page=${p}&_fields=${encodeURIComponent(fields)}&orderby=date&order=desc`;

  const absorb = (posts) => {
    for (const post of posts) {
      if (seen.has(post.id)) continue;
      seen.add(post.id);
      const m = post.meta || {};
      items.push({
        id: String(post.id),
        title: stripTags(post.title?.rendered || ''),
        desc: stripTags(post.excerpt?.rendered || ''),
        date: post.date || null,
        link: post.link,
        mid: post.featured_media || null,
        thumbUrl: null,
        thumbUrls: [],
        genres: [...new Set((post.categories || []).map((id) => maps.categories[id]).filter(Boolean))].slice(0, 5),
        models: [...new Set((post.actors || []).map((id) => maps.actors[id]).filter(Boolean))].slice(0, 6),
        tags: [...new Set((post.tags || []).map((id) => maps.tags[id]).filter(Boolean))].slice(0, 8),
        /* o REST já entrega o play (HLS) e a duração do player */
        play: usable(m.video_url) ? m.video_url : null,
        dur: saneDuration(m.duration) || null,
      });
    }
  };

  let totalPages = info.totalPages || 0;
  if (!totalPages) {
    const first = await get(pageUrl(1), HEAD);
    if (!first) throw new Error('listagem não abriu');
    totalPages = Number(first.headers.get('x-wp-totalpages')) || 1;
    info.total = Number(first.headers.get('x-wp-total')) || null;
    info.totalPages = totalPages;
    absorb(await first.json());
    done.add(1);
    await writeJSON(F_META, items);
    await writeJSON(F_INFO, info);
  }
  if (info.complete) {
    console.log(`  metadados em cache: ${items.length} posts`);
    return items;
  }

  const last = Math.min(totalPages, pagesWanted === Infinity ? totalPages : pagesWanted);
  const rest = Array.from({ length: last }, (_, i) => i + 1).filter((p) => !done.has(p));
  console.log(`  páginas: ${last} (${done.size} em cache) · ${items.length} posts`);

  let sinceSave = 0;
  await pool(rest, 4, async (p) => {
    const arr = await fetchJSON(pageUrl(p));
    if (!Array.isArray(arr)) return;
    absorb(arr);
    done.add(p);
    process.stdout.write(`\r  metadados: ${items.length} posts · página ${done.size}/${last}   `);
    if (++sinceSave >= 4) {
      info.pages = [...done];
      await writeJSON(F_META, items);
      await writeJSON(F_INFO, info);
      sinceSave = 0;
    }
  }, null);
  process.stdout.write('\n');

  if (done.size >= totalPages) info.complete = true;
  info.pages = [...done];
  await writeJSON(F_META, items);
  await writeJSON(F_INFO, info);
  return items;
}

/* ---------- fase: player (só quem não veio com play no REST) ---------- */

async function phasePlayer(items) {
  const cache = await readJSON(F_PLAYER, {});
  const pending = items.filter((it) => !it.play && cache[it.id] === undefined);
  if (!pending.length) {
    console.log(`  player: ${Object.values(cache).filter(Boolean).length} recuperados do iframe`);
    return cache;
  }

  let sinceSave = 0;
  const save = async () => { await writeJSON(F_PLAYER, cache); sinceSave = 0; };
  await pool(pending, WORKERS, async (it) => {
    const html = await getText(it.link, HEAD);
    if (!html) return;                       /* transitório: tenta na próxima run */
    const play = pickPlay(playerSources(html));
    cache[it.id] = play || '';
    it.play = play || null;
    if (++sinceSave >= 300) await save();
  }, 'player');
  await save();
  return cache;
}

/* ---------- fase: capas (mídia em lote) ---------- */

const SIZE_ORDER = ['full', 'large', 'post-thumbnail', 'wpst_thumb_medium', 'medium', 'thumbnail'];

async function phaseMedia(items) {
  const cache = await readJSON(F_MEDIA, {});
  const ids = [...new Set(items.map((it) => it.mid).filter(Boolean))];
  const missing = ids.filter((id) => cache[id] === undefined);
  if (missing.length) {
    console.log(`  mídia faltando: ${missing.length}`);
    for (let i = 0; i < missing.length; i += 100) {
      const chunk = missing.slice(i, i + 100);
      const arr = await fetchJSON(`${API}/media?include=${chunk.join(',')}&per_page=100&_fields=id,source_url,media_details`);
      if (Array.isArray(arr)) {
        for (const m of arr) {
          const sizes = m.media_details?.sizes || {};
          const u = SIZE_ORDER.map((k) => sizes[k]?.source_url).filter(Boolean);
          cache[m.id] = { u: [...new Set(u)], s: m.source_url || null };
        }
      }
      for (const id of chunk) if (cache[id] === undefined) cache[id] = null;
      await writeJSON(F_MEDIA, cache);
      process.stdout.write(`\r  mídia: ${Math.min(i + 100, missing.length)}/${missing.length}   `);
    }
    process.stdout.write('\n');
  }
  for (const it of items) {
    if (it.thumbUrl || !it.mid) continue;
    const m = cache[it.mid];
    if (!m) continue;
    it.thumbUrls = m.u;
    it.thumbUrl = m.u[0] || m.s || null;
  }
  await writeJSON(F_META, items);
  return cache;
}

/* ---------- fase: probe ---------- */

/* o CDN responde o manifesto pro próprio site; de fora (app) recusa */
const PROBE_HEAD_SITE = {
  'user-agent': UA,
  referer: `${SITE}/`,
  origin: SITE,
  accept: '*/*',
  'accept-language': 'pt-BR,pt;q=0.9,en;q=0.8',
};

async function probeOnce(url, headers, readBody) {
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(url, { headers, signal: ctrl.signal, redirect: 'follow' });
    const ct = String(r.headers.get('content-type') || '');
    const acao = r.headers.get('access-control-allow-origin');
    let ok = r.status === 200 || r.status === 206;
    let body = '';
    if (ok && readBody) {
      body = (await r.text()).slice(0, 64);
      if (/mpegurl/i.test(ct) || /\.m3u8(\?|$)/i.test(url)) ok = /^#EXTM3U/.test(body.trim());
    } else if (r.body) { try { await r.arrayBuffer(); } catch {} }
    return { s: r.status, ct, acao, ok };
  } catch (e) {
    return { s: 0, ct: '', acao: null, ok: false, err: e.message };
  } finally {
    clearTimeout(to);
  }
}

async function phaseProbe(items) {
  const cache = await readJSON(F_PROBE, {});
  const urls = [...new Set(items.map((it) => it.play).filter(Boolean))];
  const pending = urls.filter((u) => cache[u] === undefined);
  if (pending.length) {
    console.log(`  probe faltando: ${pending.length}`);
    let sinceSave = 0;
    const save = async () => { await writeJSON(F_PROBE, cache); sinceSave = 0; };
    await pool(pending, 10, async (url) => {
      await paced(new URL(url).host, 60);
      cache[url] = await probeOnce(url, PROBE_HEAD_SITE, true);
      if (++sinceSave >= 500) await save();
    }, 'probe');
    await save();
  }
  const list = Object.entries(cache);
  const ok = list.filter(([, p]) => p.ok).length;
  console.log(`  probe: ${ok}/${list.length} plays válidos`);
  return cache;
}

/* ---------- fase: thumbs ---------- */

async function phaseThumbs(items, probe) {
  const todo = [];
  for (const it of items) {
    if (!it.play || !probe[it.play]?.ok) continue;
    try { await fs.access(path.join(THUMB_DIR, `${it.id}.jpg`)); } catch { todo.push(it); }
  }
  console.log(`  thumbs faltando: ${todo.length}`);
  if (!todo.length) return;

  let big = 0;
  await pool(todo, 10, async (it) => {
    const candidates = [...new Set([it.thumbUrl, ...(it.thumbUrls || [])].filter(Boolean))].slice(0, 4);
    let best = null;
    for (const url of candidates) {
      await paced(new URL(url).host, 40);
      const r = await get(url, { 'user-agent': UA, referer: `${SITE}/`, accept: 'image/*,*/*' });
      if (!r) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 500) continue;
      if (!best || buf.length < best.length) best = buf;
      if (buf.length <= MAX_THUMB_BYTES) break;
    }
    if (!best) return;
    if (best.length > MAX_THUMB_BYTES) big++;
    await fs.writeFile(path.join(THUMB_DIR, `${it.id}.jpg`), best);
  }, 'thumbs');
  if (big) console.log(`  thumbs >200KB: ${big}`);
}

/* ---------- build ---------- */

export async function build() {
  const meta = await readJSON(F_META, []);
  const probe = await readJSON(F_PROBE, {});
  const player = await readJSON(F_PLAYER, {});

  const items = [];
  const skipped = { semPlay: 0, playMorto: 0, semThumb: 0, semTitulo: 0, duracaoInvalida: 0 };
  const mortos = {};

  for (const it of meta) {
    const title = cleanText(it.title);
    if (!titleOK(title)) { skipped.semTitulo++; continue; }

    const play = it.play || player[it.id] || '';
    if (!play) { skipped.semPlay++; continue; }

    const p = probe[play];
    if (!p?.ok) {
      skipped.playMorto++;
      try { mortos[new URL(play).host] = (mortos[new URL(play).host] || 0) + 1; } catch {}
      continue;
    }

    try { await fs.access(path.join(THUMB_DIR, `${it.id}.jpg`)); } catch { skipped.semThumb++; continue; }

    const rawDur = it.dur ?? null;
    const duration = saneDuration(rawDur);
    if (rawDur && !duration) skipped.duracaoInvalida++;

    const genres = (it.genres || [])
      .map((g) => String(g).trim())
      .filter((g) => g && !/^uncategorized$/i.test(g))
      .slice(0, 5);
    const finalGenres = genres.length ? genres : ['Amador'];

    items.push({
      id: `${key}-${it.id}`,
      source: key,
      title,
      desc: cleanText(it.desc || '').slice(0, 320),
      date: it.date || null,
      link: it.link,
      thumb: `assets/thumbs/${key}/${it.id}.jpg`,
      duration,
      genres: finalGenres,
      models: (it.models || []).slice(0, 6),
      tags: (it.tags || []).slice(0, 8),
      primary: finalGenres[0],
      play,
    });
  }

  const { items: uniq, duplicates } = dedupe(items);
  const info = await readJSON(F_INFO, {});
  return saveCatalog(key, uniq, {
    label,
    site: SITE,
    totalSite: info.total || meta.length,
    postsLidos: meta.length,
    skipped,
    duplicates,
    hostsMortos: mortos,
    /* vazouxx.com reflete CORS/hotlink apenas para a origem do site */
    origemLiberada: SITE,
  });
}

export async function run({ pages = Infinity } = {}) {
  await fs.mkdir(DIR, { recursive: true });
  await fs.mkdir(THUMB_DIR, { recursive: true });

  const meta = await phaseMeta(pages);
  console.log(`  listados: ${meta.length}`);

  await phasePlayer(meta);
  const comPlay = meta.filter((it) => it.play).length;
  console.log(`  com play: ${comPlay}/${meta.length}`);

  await phaseMedia(meta);
  const probe = await phaseProbe(meta);
  await phaseThumbs(meta, probe);
  return build();
}
