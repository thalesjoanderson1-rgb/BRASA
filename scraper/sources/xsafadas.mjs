/**
 * fonte: xsafadas.net — WordPress REST + MP4 em `videos.xsafadas.net`
 *
 * O tema publica o vídeo inteiro direto no post (`<figure class="wp-block-video">`
 * com `<video src="https://videos.xsafadas.net/video-<id>.mp4">`), sem JSON-LD
 * VideoObject e sem player intermediário — não existe preview nesse host.
 *
 * Detalhes que fogem do `wpgen`:
 *   - o host de mídia tem hotlink protection: sem `Referer` de xsafadas.net
 *     devolve 403. O probe registra isso (`ref`) em vez de descartar o item.
 *   - não há duração no HTML: é lida do átomo `mvhd` do próprio MP4 (Range),
 *     com `moov` no começo (posts novos) ou no fim (posts antigos).
 *   - `content.rendered` da REST já traz o `<video>` → não precisa baixar a
 *     página de cada post.
 *
 * Fases (retomáveis em `.cache/xsafadas/`):
 *   meta   → posts da REST (título, descrição, gêneros, capa)
 *   media  → capas de fallback em lote (`/media?include=`)
 *   thumbs → `assets/thumbs/xsafadas/{id}.jpg` (poster do vídeo)
 *   video  → tamanho + duração + se exige Referer do site
 *   build  → `data/xsafadas.json`
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  UA, CACHE, THUMBS, pool, readJSON, writeJSON,
  decode, stripTags, sleep, saveCatalog, cleanText,
  saneDuration, titleOK, dedupe, MAX_THUMB_BYTES,
} from '../lib.mjs';

export const key = 'xsafadas';
export const label = 'X Safadas';

const SITE = 'https://www.xsafadas.net';
const API = `${SITE}/wp-json/wp/v2`;
const PER_PAGE = 100;

/* referer/origin com que o app toca o vídeo (é o que decide se toca sozinho) */
const APP_ORIGIN = 'http://127.0.0.1:5179';

const DIR = path.join(CACHE, key);
const F_META = path.join(DIR, 'meta.json');
const F_INFO = path.join(DIR, 'info.json');
const F_MAPS = path.join(DIR, 'maps.json');
const F_MEDIA = path.join(DIR, 'media.json');
const F_VIDEO = path.join(DIR, 'video.json');
const THUMB_DIR = path.join(THUMBS, key);

const HEAD = {
  'user-agent': UA,
  referer: `${SITE}/`,
  accept: 'application/json,text/html;q=0.9,*/*;q=0.8',
  'accept-language': 'pt-BR,pt;q=0.9,en;q=0.8',
};

/* headers de um <video> cross-site tocando no app local */
const APP_HEAD = {
  'user-agent': UA,
  referer: `${APP_ORIGIN}/`,
  origin: APP_ORIGIN,
  accept: '*/*',
  'accept-language': 'pt-BR,pt;q=0.9,en;q=0.8',
  'sec-fetch-site': 'cross-site',
  'sec-fetch-mode': 'no-cors',
  'sec-fetch-dest': 'video',
};

/* ---------- rede: ritmo por host + backoff em 429/403 ---------- */

const pace = new Map();
const strikes = new Map();

class Blocked extends Error {}

const MAX_STRIKES = Math.max(1, Number(process.env.XSA_STRIKES) || 15);

async function paced(host, gapMs) {
  const now = Date.now();
  const at = Math.max(now, pace.get(host) || 0);
  pace.set(host, at + gapMs);
  if (at > now) await sleep(at - now);
}

async function req(url, headers, { gap = 70, tries = 4, binary = false, accept403 = false } = {}) {
  const host = new URL(url).host;
  for (let i = 0; i < tries; i++) {
    await paced(host, gap);
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 25000);
    let r = null;
    try {
      r = await fetch(url, { headers, signal: ctrl.signal, redirect: 'follow' });
    } catch {
      /* rede/abort: tenta de novo */
    } finally {
      clearTimeout(to);
    }

    if (r) {
      if (r.ok) {
        strikes.set(host, 0);
        const body = binary ? Buffer.from(await r.arrayBuffer()) : await r.text();
        return { status: r.status, headers: r.headers, body };
      }
      /* 403 esperado (teste de hotlink): devolve na hora, sem contar strike */
      if (accept403 && (r.status === 403 || r.status === 401)) {
        if (r.body) { try { await r.arrayBuffer(); } catch { /* noop */ } }
        return { status: r.status, headers: r.headers, body: null };
      }
      if (r.status === 400 || r.status === 404 || r.status === 410) {
        return { status: r.status, headers: r.headers, body: null };
      }
      const n = (strikes.get(host) || 0) + 1;
      strikes.set(host, n);
      await sleep(Math.min(30000, 1000 * n * (i + 1)));
      if (n >= MAX_STRIKES) throw new Blocked(`${host} está bloqueando (${r.status}) — pare e tente mais tarde`);
      continue;
    }
    await sleep(600 * (i + 1));
  }
  return { status: 0, headers: null, body: null };
}

/* ---------- extração do play a partir do content.rendered ---------- */

const VIDEO_HOST = /^videos\.xsafadas\.net$/i;
const REJECT = /(_preview|preview\.|_trailer|trailer_|-trailer|\/preview)/i;

const isMp4 = (u = '') => /^https?:\/\/[^"'\s]+\.mp4(\?|#|$)/i.test(u);

function playOf(content = '') {
  const tags = [...content.matchAll(/<video\b[^>]*>/gi)].map((m) => m[0]);

  const cand = [];
  for (const tag of tags) {
    const src = /\bsrc=["']([^"']+)["']/i.exec(tag)?.[1];
    if (src) cand.push(decode(src));
  }
  for (const m of content.matchAll(/<source\b[^>]*>/gi)) {
    const src = /\bsrc=["']([^"']+)["']/i.exec(m[0])?.[1];
    if (src) cand.push(decode(src));
  }

  const posterTag = tags.find((t) => /\bposter=["']([^"']+)["']/i.test(t));
  const poster = posterTag ? decode(/\bposter=["']([^"']+)["']/i.exec(posterTag)[1]) : null;

  const ok = cand.filter((u) => {
    try { return VIDEO_HOST.test(new URL(u).host) && isMp4(u) && !REJECT.test(u); } catch { return false; }
  });

  return { play: ok[0] || null, poster, alt: [...new Set(ok)].slice(1, 6) };
}

/* ---------- duração a partir do próprio MP4 ---------- */

/* mvhd no começo: percorre os boxes do topo */
function mvhdHead(buf) {
  let off = 0;
  while (off + 8 <= buf.length) {
    let size = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    if (size === 1) size = Number(buf.readBigUInt64BE(off + 8));
    else if (size === 0) size = buf.length - off;
    if (size < 8) return null;
    if (type === 'moov') {
      const found = mvhdScan(buf.subarray(off, Math.min(off + size, buf.length)));
      return found ?? { moov: true };
    }
    if (type === 'mdat') return { moovAtEnd: true, at: off + size };
    off += size;
  }
  return null;
}

/* mvhd em qualquer offset (usado no tail, com moov no fim do arquivo) */
function mvhdScan(buf) {
  const i = buf.indexOf('mvhd', 0, 'latin1');
  if (i < 0) return null;
  const ver = buf[i + 4];
  const ts = ver === 1 ? buf.readUInt32BE(i + 4 + 20) : buf.readUInt32BE(i + 4 + 12);
  const du = ver === 1 ? Number(buf.readBigUInt64BE(i + 4 + 24)) : buf.readUInt32BE(i + 4 + 16);
  if (!ts || ts > 1e7 || !du) return null;
  const dur = du / ts;
  if (!Number.isFinite(dur) || dur <= 0) return null;
  return { dur };
}

const totalOf = (headers) => {
  const cr = headers?.get('content-range') || '';
  const m = /\/(\d+)\s*$/.exec(cr);
  return m ? Number(m[1]) : null;
};

/* um GET com Range: status, tamanho total e bytes pedidos */
async function rangeGet(url, headers, range, opts = {}) {
  const r = await req(url, { ...headers, range }, { gap: 90, tries: 3, binary: true, ...opts });
  return {
    s: r.status,
    ct: r.headers?.get('content-type') || '',
    cors: r.headers?.get('access-control-allow-origin') || null,
    size: totalOf(r.headers),
    buf: r.body,
  };
}

/* ---------- fases ---------- */

async function phaseMaps() {
  const cached = await readJSON(F_MAPS, null);
  if (cached?.categories) return cached;

  const out = { categories: {}, tags: {}, modelos: {}, at: new Date().toISOString() };
  const grab = async (tax, path_, cap) => {
    const map = {};
    for (let p = 1; p <= cap; p++) {
      const r = await req(`${API}/${path_}?per_page=100&page=${p}&_fields=id,name`, HEAD, { gap: 250 });
      if (!r.body) break;
      let arr;
      try { arr = JSON.parse(r.body); } catch { break; }
      if (!Array.isArray(arr) || !arr.length) break;
      for (const t of arr) {
        const name = decode(String(t.name || '')).trim();
        if (!name || /^\d+$/.test(name)) continue;
        map[t.id] = name;
      }
      if (arr.length < 100) break;
    }
    return map;
  };

  out.categories = await grab('category', 'categories', 2);
  out.tags = await grab('post_tag', 'tags', 26);
  out.modelos = await grab('modelos', 'modelos', 6);

  await writeJSON(F_MAPS, out);
  console.log(`  taxonomias: ${Object.keys(out.categories).length} categorias · ${Object.keys(out.tags).length} tags · ${Object.keys(out.modelos).length} modelos`);
  return out;
}

async function phaseMeta(pagesWanted = Infinity) {
  const cached = await readJSON(F_META, []);
  const items = Array.isArray(cached) ? cached : [];
  const info = await readJSON(F_INFO, {});
  if (info.complete) {
    console.log(`  metadados em cache: ${items.length} posts`);
    return items;
  }

  const maps = await phaseMaps();
  const seen = new Set(items.map((it) => it.id));
  const done = new Set(info.pages || []);

  const fields = ['id', 'date', 'link', 'title', 'excerpt', 'content', 'categories', 'tags', 'modelos', 'featured_media'].join(',');
  const pageUrl = (p) => `${API}/posts?per_page=${PER_PAGE}&page=${p}&orderby=id&order=asc&_fields=${fields}`;

  let total = info.total || null;
  let totalPages = info.totalPages || null;

  const absorb = (posts) => {
    for (const post of posts) {
      const id = String(post.id);
      if (seen.has(id)) continue;
      seen.add(id);

      const { play, poster, alt } = playOf(post.content?.rendered || '');
      const genres = (post.categories || []).map((id) => maps.categories[id]).filter(Boolean);
      const tags = (post.tags || []).map((id) => maps.tags[id]).filter(Boolean);
      const models = (post.modelos || []).map((id) => maps.modelos[id]).filter(Boolean);

      items.push({
        id: String(post.id),
        title: stripTags(post.title?.rendered || ''),
        desc: stripTags(post.excerpt?.rendered || ''),
        date: post.date || null,
        link: post.link,
        mid: post.featured_media || null,
        play,
        poster,
        alt,
        genres: [...new Set(genres)].slice(0, 5),
        tags: [...new Set(tags)].slice(0, 8),
        models: [...new Set(models)].slice(0, 6),
      });
    }
  };

  /* a primeira página define o total; as outras vão 4 por vez */
  const first = await req(pageUrl(1), HEAD, { gap: 400 });
  if (!first.body) throw new Error('listagem não abriu');

  total = Number(first.headers.get('x-wp-total')) || total;
  totalPages = Number(first.headers.get('x-wp-totalpages')) || totalPages || 1;
  info.total = total;
  info.totalPages = totalPages;

  absorb(JSON.parse(first.body));
  done.add(1);

  const rest = Array.from({ length: Math.max(0, totalPages - 1) }, (_, i) => i + 2)
    .filter((p) => !done.has(p))
    .filter((p) => pagesWanted === Infinity || p <= pagesWanted);
  console.log(`  páginas: ${totalPages}${done.size > 1 ? ` · ${done.size - 1} já em cache` : ''}${pagesWanted === Infinity ? '' : ` · limitado a ${pagesWanted}`}`);

  let sinceSave = 0;
  const save = async () => {
    info.pages = [...done].sort((a, b) => a - b);
    await writeJSON(F_META, items);
    await writeJSON(F_INFO, info);
    sinceSave = 0;
  };

  try {
    await pool(rest, 4, async (p) => {
      const r = await req(pageUrl(p), HEAD, { gap: 120 });
      if (!r.body) return;
      let posts;
      try { posts = JSON.parse(r.body); } catch { return; }
      if (!Array.isArray(posts)) return;
      absorb(posts);
      done.add(p);
      process.stdout.write(`\r  metadados: ${items.length} posts · página ${done.size}/${totalPages}   `);
      if (++sinceSave >= 5) await save();
    }, null);
  } finally {
    process.stdout.write('\n');
    await save();
  }

  if (done.size >= totalPages) info.complete = true;
  await save();

  const semPlay = items.filter((it) => !it.play).length;
  console.log(`  metadados: ${items.length} posts${semPlay ? ` · sem mp4: ${semPlay}` : ''}`);
  return items;
}

/* capas de fallback: `/media?include=` em lotes de 100 */
async function phaseMedia(items) {
  const cache = await readJSON(F_MEDIA, {});
  const mids = [...new Set(items.map((it) => it.mid).filter(Boolean))];
  const missing = mids.filter((id) => cache[id] === undefined);
  if (!missing.length) {
    console.log(`  mídia em cache: ${Object.keys(cache).length}`);
    return cache;
  }

  for (let i = 0; i < missing.length; i += 100) {
    const chunk = missing.slice(i, i + 100);
    const r = await req(`${API}/media?include=${chunk.join(',')}&per_page=100&_fields=id,source_url,media_details`, HEAD, { gap: 220 });
    if (r.body) {
      try {
        const arr = JSON.parse(r.body);
        for (const m of arr) {
          const sizes = m.media_details?.sizes || {};
          const pick = ['medium', 'thumbnail', 'post-thumbnail', 'medium_large']
            .map((k) => sizes[k]?.source_url)
            .filter(Boolean);
          cache[m.id] = { u: [...new Set(pick)], s: m.source_url || null };
        }
      } catch { /* tenta na próxima run */ }
    }
    for (const id of chunk) if (cache[id] === undefined) cache[id] = null;
    process.stdout.write(`\r  mídia: ${Math.min(i + 100, missing.length)}/${missing.length}   `);
  }
  process.stdout.write('\n');

  await writeJSON(F_MEDIA, cache);
  return cache;
}

/* variantes menores que o WordPress gera para a mesma imagem */
function shrinkCandidates(url) {
  const stem = url.split('?')[0]
    .replace(/\.(?:jpe?g|png|webp)$/i, '')
    .replace(/-\d+x\d+$/i, '')
    .replace(/-scaled$/i, '');
  return ['-240x180.jpg', '-300x169.jpg', '-197x110.jpg'].map((s) => `${stem}${s}`);
}

async function phaseThumbs(items, media) {
  const todo = [];
  for (const it of items) {
    if (!it.play) continue;
    try { await fs.access(path.join(THUMB_DIR, `${it.id}.jpg`)); } catch { todo.push(it); }
  }
  console.log(`  thumbs faltando: ${todo.length}`);

  let big = 0;
  try {
    await pool(todo, 12, async (it) => {
      const m = it.mid ? media[it.mid] : null;
      const candidates = [...new Set([it.poster, m?.u?.[0], m?.s].filter(Boolean))];
      let best = null;

      for (const url of candidates) {
        const r = await req(url, { ...HEAD, referer: `${SITE}/` }, { gap: 80, tries: 3, binary: true });
        if (!r.body || r.body.length < 500) continue;
        if (!best || r.body.length < best.length) best = r.body;
        if (r.body.length <= MAX_THUMB_BYTES) break;
      }

      /* ainda grande: tenta as variantes redimensionadas do WordPress */
      if (best && best.length > MAX_THUMB_BYTES && candidates[0]) {
        for (const url of shrinkCandidates(candidates[0])) {
          const r = await req(url, HEAD, { gap: 80, tries: 2, binary: true });
          if (!r.body || r.body.length < 500 || r.body.length > MAX_THUMB_BYTES) continue;
          best = r.body;
          break;
        }
      }

      if (!best) return;
      if (best.length > MAX_THUMB_BYTES) big++;
      await fs.writeFile(path.join(THUMB_DIR, `${it.id}.jpg`), best);
    }, 'thumbs');
  } catch (e) {
    if (!(e instanceof Blocked)) throw e;
    console.log(`  ${e.message}`);
  }
  if (big) console.log(`  thumbs >200KB: ${big}`);
}

/* ---------- tamanho + duração + dependência de Referer ---------- */

async function probePlay(url, knownRef) {
  const head = await rangeGet(url, { ...HEAD, referer: `${SITE}/` }, 'bytes=0-131071');

  if (head.s !== 200 && head.s !== 206) {
    return { s: head.s, ct: head.ct, cors: head.cors, size: head.size, dur: null, ref: false, ok: false };
  }

  let info = mvhdHead(head.buf || Buffer.alloc(0));
  let dur = info?.dur ?? null;

  /* moov maior que 128KB: pede mais um pedaço do começo */
  if (!dur && info?.moov) {
    const more = await rangeGet(url, { ...HEAD, referer: `${SITE}/` }, 'bytes=0-1048575');
    if (more.s === 200 || more.s === 206) dur = mvhdScan(more.buf || Buffer.alloc(0))?.dur ?? null;
  }

  /* `moov` no fim (posts antigos): pede exatamente o trecho onde ele começa */
  if (!dur && info?.moovAtEnd) {
    const ranges = [];
    if (info.at) ranges.push(`bytes=${info.at}-${info.at + 1048575}`);
    ranges.push('bytes=-524288', 'bytes=-2097152');
    for (const tail of ranges) {
      const t = await rangeGet(url, { ...HEAD, referer: `${SITE}/` }, tail);
      if (t.s !== 200 && t.s !== 206) break;
      const scan = mvhdScan(t.buf || Buffer.alloc(0));
      if (scan?.dur) { dur = scan.dur; break; }
    }
  }
  if (!dur) dur = mvhdScan(head.buf || Buffer.alloc(0))?.dur ?? null;

  /* knownRef true: o host já provou que exige Referer do site (amostra global) */
  let ref = knownRef === true;
  if (knownRef === null) {
    const app = await rangeGet(url, APP_HEAD, 'bytes=0-0', { accept403: true, tries: 1 });
    ref = !(app.s === 200 || app.s === 206);
  }

  return {
    s: head.s,
    ct: head.ct,
    cors: head.cors,
    size: head.size,
    dur: dur ? Math.round(dur) : null,
    ref,
    ok: true,
  };
}

async function phaseVideo(items) {
  const cache = await readJSON(F_VIDEO, {});
  const info = await readJSON(F_INFO, {});
  const urls = [...new Set(items.map((it) => it.play).filter(Boolean))];
  const pending = urls.filter((u) => cache[u] === undefined || cache[u] === null);
  if (!pending.length) {
    console.log(`  plays em cache: ${urls.length}`);
    return cache;
  }
  console.log(`  plays faltando: ${pending.length}`);

  /* amostra: o host exige Referer do site? Se sim, pula o probe do app no resto */
  let hostRef = info.refererRequired;
  if (hostRef === undefined) {
    const sample = pending.filter((_, i) => i % Math.max(1, Math.floor(pending.length / 12)) === 0).slice(0, 12);
    let blocked = 0;
    for (const u of sample) {
      const app = await rangeGet(u, APP_HEAD, 'bytes=0-0', { accept403: true, tries: 1 });
      if (!(app.s === 200 || app.s === 206)) blocked++;
    }
    hostRef = blocked === sample.length && sample.length > 0;
    info.refererRequired = hostRef;
    await writeJSON(F_INFO, info);
    console.log(`  referer do site obrigatório: ${hostRef ? 'sim' : 'não'} (amostra ${sample.length})`);
  }
  /* true = todo o host exige referer; null = confere URL por URL */
  const knownRef = hostRef === true ? true : null;

  let sinceSave = 0;
  let failed = 0;
  const save = async () => { await writeJSON(F_VIDEO, cache); sinceSave = 0; };

  try {
    await pool(pending, 12, async (url) => {
      const r = await probePlay(url, knownRef);
      if (!r.s) { failed++; return; }        /* rede: não cacheia */
      cache[url] = r;
      if (++sinceSave >= 200) await save();
    }, 'plays');
  } finally {
    await save();
  }

  if (failed) console.log(`  plays sem resposta (tenta de novo): ${failed}`);
  const okCount = urls.filter((u) => cache[u]?.ok).length;
  console.log(`  plays ok: ${okCount}/${urls.length}`);
  return cache;
}

/* ---------- build ---------- */

export async function build() {
  const meta = await readJSON(F_META, []);
  const media = await readJSON(F_MEDIA, {});
  const video = await readJSON(F_VIDEO, {});
  const info = await readJSON(F_INFO, {});

  const items = [];
  const skipped = { semPlay: 0, playNaoResponde: 0, semThumb: 0, semTitulo: 0, duracaoInvalida: 0 };

  for (const it of meta) {
    const title = cleanText(it.title);
    if (!titleOK(title)) { skipped.semTitulo++; continue; }
    if (!it.play) { skipped.semPlay++; continue; }

    const v = video[it.play];
    if (!v?.ok) { skipped.playNaoResponde++; continue; }

    try { await fs.access(path.join(THUMB_DIR, `${it.id}.jpg`)); } catch { skipped.semThumb++; continue; }

    const rawDur = v.dur ?? null;
    const duration = saneDuration(rawDur);
    if (rawDur && !duration) skipped.duracaoInvalida++;

    const genres = (it.genres || []).map((g) => String(g).trim()).filter(Boolean).slice(0, 5);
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
      play: it.play,
    });
  }

  const { items: uniq, duplicates } = dedupe(items);

  const sizes = uniq.map((it) => video[it.play]?.size).filter((n) => Number.isFinite(n) && n > 0);
  const avgBytes = sizes.length ? Math.round(sizes.reduce((a, b) => a + b, 0) / sizes.length) : null;
  const refererRequired = info.refererRequired === true || Object.values(video).some((v) => v?.ref);

  return saveCatalog(key, uniq, {
    label,
    site: SITE,
    totalSite: info.total || null,
    postsLidos: meta.length,
    skipped,
    duplicates,
    /* o MP4 de videos.xsafadas.net só responde com Referer de xsafadas.net */
    refererRequired,
    playMode: 'url direta do mp4 (exige Referer do site)',
    nota: 'videos.xsafadas.net tem hotlink protection: sem Referer https://www.xsafadas.net/ responde 403. O browser do app manda Referer de 127.0.0.1 — para tocar no app é preciso um proxy que repita o referer do site.',
    media: {
      host: 'videos.xsafadas.net',
      urlPattern: 'https://videos.xsafadas.net/video-<id>.mp4',
      avgBytes,
      avgMB: avgBytes ? Number((avgBytes / 1048576).toFixed(1)) : null,
      sized: sizes.length,
    },
  });
}

export async function run({ pages } = {}) {
  await fs.mkdir(DIR, { recursive: true });
  await fs.mkdir(THUMB_DIR, { recursive: true });

  const meta = await phaseMeta(pages);
  const media = await phaseMedia(meta);
  await phaseThumbs(meta, media);
  await phaseVideo(meta);
  return build();
}
