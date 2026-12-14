/* fonte: mixputaria.com — WordPress REST + player ane-player (mp4 em videos.mixputaria.com)
 *
 * O post não traz o <video> no HTML: a página publica um VideoObject em JSON-LD
 * (contentUrl, duration, thumbnailUrl, description) e o player só repete a mesma
 * fonte em `/wp-content/plugins/ane-player/player.php?v={id}` (8 KB — bom fallback).
 *
 * O mp4 mora em videos.mixputaria.com, que está atrás de proteção de hotlink do
 * Cloudflare: sem `Referer: https://www.mixputaria.com/` responde 403. O browser
 * do app não consegue forjar esse referer, então o `play` sai no formato do proxy
 * do servidor (`/mp4?p={link}` — mesmo contrato de clube/tubepussy) e é o servidor
 * que busca a página, acha o contentUrl e transmite o mp4 com o referer certo.
 *
 * Fases (retomáveis em `.cache/mixputaria/`):
 *   maps   → categorias/tags/modelo_porno/Famosas em id→nome
 *   meta   → posts da REST (per_page=100, `_fields` enxuto: sem `_embed` de 7 MB)
 *   media  → capas em lote (`/media?include=`), variantes pequenas
 *   detail → página do post: mp4, duração, capa/descrição de fallback
 *   thumbs → `assets/thumbs/mixputaria/{id}.jpg`
 *   probe  → o mp4 está vivo? (Range de 1 KB com o referer do site)
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  UA, CACHE, THUMBS, pool, readJSON,
  decode, stripTags, sleep, saveCatalog, cleanText,
  saneDuration, titleOK, dedupe, MAX_THUMB_BYTES,
} from '../lib.mjs';

const SITE = 'https://www.mixputaria.com';
const API = `${SITE}/wp-json/wp/v2`;
const PER_PAGE = 100;
const WORKERS = 12;

const HEAD = {
  'user-agent': UA,
  referer: `${SITE}/`,
  accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
  'accept-language': 'pt-BR,pt;q=0.9,en;q=0.8',
};

const DIR = path.join(CACHE, 'mixputaria');
const F_MAPS = path.join(DIR, 'maps.json');
const F_META = path.join(DIR, 'meta.json');
const F_INFO = path.join(DIR, 'meta.info.json');
const F_MEDIA = path.join(DIR, 'media.json');
const F_DETAIL = path.join(DIR, 'detail.json');
const F_PROBE = path.join(DIR, 'probe.json');
const THUMB_DIR = path.join(THUMBS, 'mixputaria');

/* tamanhos do tema, do mais nítido ao menor — todos abaixo de ~50 KB */
const SIZE_ORDER = ['medium_large', 'mix-slide-image', 'post-thumbnail', 'mix-card-default', 'medium', 'thumbnail'];

export const key = 'mixputaria';
export const label = 'Mix Putaria';

/* ---------- rede: ritmo por host, espera global no 429 e disjuntor ---------- */

const pace = new Map();
let gate = 0;          /* instante até o qual todo mundo espera (WAF bateu) */
let strikes = 0;

class Blocked extends Error {}

async function paced(host, gap) {
  const now = Date.now();
  const at = Math.max(now, pace.get(host) || 0, gate);
  pace.set(host, at + gap);
  if (at > now) await sleep(at - now);
}

async function fetchText(url, { gap = 90, tries = 4, referer = `${SITE}/` } = {}) {
  const host = new URL(url).host;
  for (let i = 0; i < tries; i++) {
    await paced(host, gap);
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 25000);
    let r = null;
    try {
      r = await fetch(url, { headers: { ...HEAD, referer }, signal: ctrl.signal, redirect: 'follow' });
    } catch { /* rede */ } finally { clearTimeout(to); }

    if (!r) { await sleep(700 * (i + 1)); continue; }
    if (r.status === 200) {
      strikes = 0;
      try { return { status: 200, text: await r.text(), headers: r.headers }; } catch { return { status: 0, text: null }; }
    }
    if (r.status === 404 || r.status === 410) return { status: r.status, text: null };
    if (r.status !== 403 && r.status !== 429 && r.status !== 503) return { status: r.status, text: null };

    /* WAF/limite: pausa o pool inteiro antes de insistir */
    strikes++;
    const wait = Math.min(60000, 2500 * strikes * (i + 1));
    gate = Math.max(gate, Date.now() + wait);
    await sleep(wait);
    if (strikes >= 15) throw new Blocked(`${host} bloqueando (${r.status}) — pare e tente mais tarde`);
  }
  return { status: 0, text: null };
}

async function fetchBinary(url, { gap = 90, tries = 3, referer = `${SITE}/` } = {}) {
  const host = new URL(url).host;
  for (let i = 0; i < tries; i++) {
    await paced(host, gap);
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 25000);
    let r = null;
    try {
      r = await fetch(url, { headers: { ...HEAD, referer }, signal: ctrl.signal, redirect: 'follow' });
    } catch { /* rede */ } finally { clearTimeout(to); }
    if (!r) { await sleep(600 * (i + 1)); continue; }
    if (r.ok) return { status: r.status, buf: Buffer.from(await r.arrayBuffer()) };
    if (r.status === 404 || r.status === 410) return { status: r.status, buf: null };
    if (r.status === 429 || r.status === 503) gate = Math.max(gate, Date.now() + 4000 * (i + 1));
    await sleep(1000 * (i + 1));
  }
  return { status: 0, buf: null };
}

const getJSON = async (url, opts) => {
  const r = await fetchText(url, opts);
  if (!r.text) return null;
  try { return JSON.parse(r.text); } catch { return null; }
};

/* cache só aparece completo (tmp + rename): um Ctrl+C no meio não deixa arquivo pela metade */
async function saveJSON(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data));
  await fs.rename(tmp, file);
}

/* ---------- extração ---------- */

const isoDur = (value) => {
  if (value == null) return null;
  const s = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const m = /P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?/i.exec(s);
  if (!m) return null;
  const [, d, h, mi, se] = m;
  const total = (+d || 0) * 86400 + (+h || 0) * 3600 + (+mi || 0) * 60 + (+se || 0);
  return total > 0 ? total : null;
};

/* prévias e trailers nunca entram */
const BAD_MEDIA = /(_preview|_trailer|preview\.|trailer|blank\.mp4)/i;
const okMedia = (u) => /^https?:\/\/[^\s"']+\.mp4(\?|#|$)/i.test(u || '') && !BAD_MEDIA.test(u);

/* alguns posts antigos publicam a fonte com barra dupla (`.../videos.com//2022/06/...`),
 * que devolve 404 — com uma barra só o arquivo existe */
const fixMp4 = (u = '') => String(u).replace(/(?<!:)\/{2,}/g, '/');

function ldVideo(html) {
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    let json;
    try { json = JSON.parse(m[1]); } catch { continue; }
    const nodes = Array.isArray(json) ? json : (json['@graph'] || [json]);
    for (const n of nodes) {
      if (!n || typeof n !== 'object') continue;
      const types = Array.isArray(n['@type']) ? n['@type'] : [n['@type']];
      if (types.includes('VideoObject')) return n;
    }
  }
  return null;
}

const metaContent = (html, want) => {
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0];
    const prop = /(?:property|name)=["']([^"']+)["']/i.exec(tag)?.[1];
    if (!prop || !want.test(prop)) continue;
    const content = /content=["']([^"']+)["']/i.exec(tag)?.[1];
    if (content) return decode(content);
  }
  return null;
};

/* player.php?v={id}: página pequena, sempre com o <source> do mp4 */
function playerSource(html) {
  const src = /<source\b[^>]*\bsrc=["']([^"']+)["']/i.exec(html)?.[1]
    || /<video\b[^>]*\bsrc=["']([^"']+)["']/i.exec(html)?.[1];
  if (src) return decode(src);
  const any = (html.match(/https?:\/\/[^"'\s<>\\]+\.mp4[^"'\s<>\\]*/i) || [])[0];
  return any ? decode(any) : null;
}

/* ---------- fases ---------- */

async function phaseMaps() {
  const cached = await readJSON(F_MAPS, null);
  if (cached?.categories && cached?.tags) {
    console.log(`  taxonomias em cache: ${Object.keys(cached.categories).length} categorias · ${Object.keys(cached.tags).length} tags`);
    return cached;
  }

  const grab = async (rest, cap = 40) => {
    const map = {};
    for (let p = 1; p <= cap; p++) {
      const arr = await getJSON(`${API}/${rest}?per_page=100&page=${p}&_fields=id,name&orderby=id&order=asc`, { gap: 250 });
      if (!arr?.length) break;
      for (const t of arr) map[t.id] = decode(t.name || '').trim();
      if (arr.length < 100) break;
    }
    return map;
  };

  const out = {
    categories: await grab('categories', 3),
    tags: await grab('tags', 40),
    modelo_porno: await grab('modelo_porno', 2),
    famosas: await grab('Famosas', 2),
    at: new Date().toISOString(),
  };
  await saveJSON(F_MAPS, out);
  console.log(`  taxonomias: ${Object.keys(out.categories).length} categorias · ${Object.keys(out.tags).length} tags · ${Object.keys(out.modelo_porno).length} modelos · ${Object.keys(out.famosas).length} famosas`);
  return out;
}

/* `_fields` enxuto: `_embed=1` faria cada página de 100 posts pesar ~7 MB */
const META_FIELDS = ['id', 'date', 'link', 'title', 'excerpt', 'categories', 'tags', 'featured_media', 'modelo_porno', 'Famosas'].join(',');

const norm = (s) => stripTags(String(s || '')).replace(/\s+/g, ' ').trim();

async function phaseMeta(pagesWanted, maps) {
  const cached = await readJSON(F_META, []);
  const items = Array.isArray(cached) ? cached : [];
  const info = await readJSON(F_INFO, {});
  if (info.complete) {
    console.log(`  metadados em cache: ${items.length} posts`);
    return items;
  }

  const seen = new Set(items.map((it) => it.id));
  const done = new Set(info.pages || []);
  const maxPage = pagesWanted === Infinity ? 1000 : pagesWanted;

  const absorb = (posts) => {
    for (const post of posts) {
      const id = String(post.id);
      if (seen.has(id)) continue;
      seen.add(id);
      items.push({
        id,
        date: post.date || null,
        link: post.link,
        title: norm(post.title?.rendered),
        desc: norm(post.excerpt?.rendered),
        mid: post.featured_media || null,
        thumbUrl: null,
        thumbUrls: [],
        genres: [...new Set((post.categories || []).map((i) => maps.categories[i]).filter(Boolean))].slice(0, 5),
        models: [...new Set([
          ...(post.modelo_porno || []).map((i) => maps.modelo_porno[i]),
          ...(post.Famosas || []).map((i) => maps.famosas[i]),
        ].filter(Boolean))].slice(0, 6),
        tags: [...new Set((post.tags || []).map((i) => maps.tags[i]).filter(Boolean))].slice(0, 8),
      });
    }
  };

  const pageUrl = (p) => `${API}/posts?per_page=${PER_PAGE}&page=${p}&_fields=${encodeURIComponent(META_FIELDS)}&orderby=date&order=desc`;

  /* a primeira página também define o total de posts/páginas (x-wp-total) */
  const firstRes = await fetchText(pageUrl(1), { gap: 400 });
  if (!firstRes.text) throw new Error(`listagem não abriu (status ${firstRes.status || 'rede'}) — REST bloqueada? tente mais tarde`);
  let first;
  try { first = JSON.parse(firstRes.text); } catch { throw new Error('listagem veio com JSON inválido'); }

  const hTotal = Number(firstRes.headers?.get('x-wp-total')) || 0;
  const hPages = Number(firstRes.headers?.get('x-wp-totalpages')) || 0;
  if (hTotal) info.total = hTotal;
  if (hPages) info.totalPages = hPages;

  if (!done.has(1)) {
    absorb(first);
    done.add(1);
  }

  const last = Math.min(maxPage, info.totalPages || Math.ceil((info.total || 0) / PER_PAGE) || 50);
  const rest = Array.from({ length: Math.max(0, last - 1) }, (_, i) => i + 2).filter((p) => !done.has(p));
  console.log(`  site: ${info.total || '?'} posts em ${info.totalPages || last} páginas · lendo ${done.size + rest.length}`);

  let sinceSave = 0;
  try {
    await pool(rest, 4, async (p) => {
      const arr = await getJSON(pageUrl(p), { gap: 200 });
      if (!Array.isArray(arr)) return;
      absorb(arr);
      done.add(p);
      process.stdout.write(`\r  metadados: ${items.length} posts · página ${done.size}/${last}   `);
      if (++sinceSave >= 5) {
        info.pages = [...done];
        await saveJSON(F_META, items);
        await saveJSON(F_INFO, info);
        sinceSave = 0;
      }
    }, null);
  } finally {
    process.stdout.write('\n');
    info.pages = [...done];
    /* só considera completo quando o site inteiro foi lido (não quando um lote pequeno foi pedido) */
    if (info.totalPages ? done.size >= info.totalPages : done.size >= last) info.complete = true;
    await saveJSON(F_META, items);
    await saveJSON(F_INFO, info);
  }

  return items;
}

/* capas em lote: uma requisição de /media a cada 100 posts */
async function phaseMedia(items) {
  const cache = await readJSON(F_MEDIA, {});
  const mids = [...new Set(items.map((it) => it.mid).filter(Boolean))];
  const missing = mids.filter((id) => cache[id] === undefined);
  console.log(`  capas: ${mids.length - missing.length} em cache${missing.length ? ` · ${missing.length} a resolver` : ''}`);

  for (let i = 0; i < missing.length; i += 100) {
    const chunk = missing.slice(i, i + 100);
    const arr = await getJSON(`${API}/media?include=${chunk.join(',')}&per_page=100&_fields=id,source_url,media_details`, { gap: 200 });
    if (!Array.isArray(arr)) continue;
    for (const m of arr) {
      const sizes = m.media_details?.sizes || {};
      const urls = SIZE_ORDER.map((k) => sizes[k]?.source_url).filter(Boolean);
      if (m.source_url) urls.push(m.source_url);
      cache[m.id] = [...new Set(urls)];
    }
    for (const id of chunk) if (cache[id] === undefined) cache[id] = [];
    if (i % 500 === 0) await saveJSON(F_MEDIA, cache);
  }
  await saveJSON(F_MEDIA, cache);

  let withThumb = 0;
  for (const it of items) {
    const urls = (it.mid && cache[it.mid]) || [];
    if (urls.length) { it.thumbUrls = urls; it.thumbUrl = urls[0]; withThumb++; }
  }
  console.log(`  capas resolvidas: ${withThumb}/${items.length}`);
  return cache;
}

async function phaseDetail(items) {
  const cache = await readJSON(F_DETAIL, {});
  const pending = items.filter((it) => cache[it.id] === undefined);
  if (!pending.length) {
    console.log(`  detalhes em cache: ${Object.keys(cache).length}`);
    return { cache, falhas: 0 };
  }
  console.log(`  detalhes faltando: ${pending.length}`);

  let sinceSave = 0;
  let falhas = 0;
  const save = async () => { await saveJSON(F_DETAIL, cache); sinceSave = 0; };

  try {
    await pool(pending, WORKERS, async (it) => {
      const r = await fetchText(it.link, { gap: 90, referer: it.link });
      if (r.status === 404 || r.status === 410) {
        cache[it.id] = { play: '', dur: null, thumb: '', desc: '', dead: true };
        return;
      }
      if (!r.text) { falhas++; return; }   /* transitório: fica pendente pra próxima run */

      let play = null, dur = null, thumb = null, desc = '';
      const vo = ldVideo(r.text);
      if (vo) {
        if (okMedia(vo.contentUrl)) play = fixMp4(decode(vo.contentUrl));
        dur = isoDur(vo.duration);
        const t = Array.isArray(vo.thumbnailUrl) ? vo.thumbnailUrl[0] : vo.thumbnailUrl;
        thumb = t ? decode(t) : null;
        desc = norm(vo.description || '');
      }
      if (!play) thumb = thumb || metaContent(r.text, /^og:image$/i);
      desc = desc || norm(metaContent(r.text, /^(og:description|description)$/i));

      /* sem VideoObject (post antigo/quebrado): o player ainda publica a fonte */
      if (!play) {
        const pr = await fetchText(`${SITE}/wp-content/plugins/ane-player/player.php?v=${it.id}`, { gap: 90 });
        if (pr.text) {
          const src = playerSource(pr.text);
          if (okMedia(src)) play = fixMp4(src);
        }
      }

      cache[it.id] = { play: play || '', dur: dur ?? null, thumb: thumb || '', desc };
      if (++sinceSave >= 400) await save();
    }, 'detalhes');
  } finally {
    await save();
    await saveJSON(F_META, items);
  }

  if (falhas) console.log(`  detalhes com falha transitória (retomam na próxima run): ${falhas}`);
  return { cache, falhas };
}

async function phaseThumbs(items, detail, probe) {
  const media = await readJSON(F_MEDIA, {});
  const todo = [];
  for (const it of items) {
    /* post sem player (ou com mp4 morto) não entra no catálogo: não gasta banda */
    const p = probe[fixMp4(detail[it.id]?.play)];
    if (!p?.ok) continue;
    try { await fs.access(path.join(THUMB_DIR, `${it.id}.jpg`)); } catch { todo.push(it); }
  }
  console.log(`  thumbs faltando: ${todo.length}`);

  let big = 0;
  await pool(todo, 10, async (it) => {
    const candidates = [
      ...((it.mid && media[it.mid]) || []),
      it.thumbUrl,
      detail[it.id]?.thumb,
    ].filter(Boolean);
    const urls = [...new Set(candidates)].slice(0, 4);

    let best = null;
    for (const url of urls) {
      const r = await fetchBinary(url, { gap: 80 });
      if (!r.buf || r.buf.length < 500) continue;
      if (!best || r.buf.length < best.length) best = r.buf;
      if (r.buf.length <= MAX_THUMB_BYTES) break;
    }
    if (!best) return;
    if (best.length > MAX_THUMB_BYTES) big++;
    await fs.writeFile(path.join(THUMB_DIR, `${it.id}.jpg`), best);
  }, 'thumbs');

  if (big) console.log(`  thumbs >200KB (aceitas): ${big}`);
}

/* o mp4 precisa do referer do site: confere com Range de 1 KB.
 * videos.mixputaria.com devolve 429 acima de ~8 req/s: vai devagar e nunca
 * cacheia 429/403/erro de rede (senão o item bom sai do catálogo). */
async function phaseProbe(detail) {
  const cache = await readJSON(F_PROBE, {});
  /* limpa veredito transitório gravado por uma run anterior */
  for (const [u, v] of Object.entries(cache)) if (!v?.s || v.s === 429 || v.s === 403 || v.s === 503) delete cache[u];

  const urls = [...new Set(Object.values(detail).map((d) => fixMp4(d.play)).filter(Boolean))];
  const pending = urls.filter((u) => cache[u] === undefined);
  if (!pending.length) {
    console.log(`  probe em cache: ${urls.length}`);
    return cache;
  }
  console.log(`  probe faltando: ${pending.length}`);

  let sinceSave = 0;
  let falhas = 0;
  const save = async () => { await saveJSON(F_PROBE, cache); sinceSave = 0; };

  try {
    await pool(pending, 6, async (url) => {
      const host = new URL(url).host;
      for (let i = 0; i < 3; i++) {
        await paced(host, 170);
        const ctrl = new AbortController();
        const to = setTimeout(() => ctrl.abort(), 20000);
        let out = null;
        try {
          const r = await fetch(url, {
            headers: { ...HEAD, referer: `${SITE}/`, range: 'bytes=0-1023', accept: '*/*' },
            signal: ctrl.signal,
          });
          const ct = String(r.headers.get('content-type') || '');
          out = { s: r.status, ct, ok: (r.status === 200 || r.status === 206) && /^(video\/|application\/octet-stream)/i.test(ct) };
          try { r.body?.cancel(); } catch { /* noop */ }
        } catch { /* rede */ } finally { clearTimeout(to); }

        if (!out || !out.s) { await sleep(800 * (i + 1)); continue; }
        if (out.s === 429 || out.s === 503 || out.s === 403) {
          gate = Math.max(gate, Date.now() + 3000 * (i + 1));
          await sleep(1500 * (i + 1));
          continue;
        }
        cache[url] = out;
        if (++sinceSave >= 400) await save();
        return;
      }
      falhas++;
    }, 'probe');
  } finally {
    await save();
  }

  const ok = urls.filter((u) => cache[u]?.ok).length;
  const mortos = urls.filter((u) => cache[u] && !cache[u].ok).length;
  console.log(`  probe: ${ok} ok · ${mortos} mortos · ${falhas} sem resposta (retomam)`);
  return cache;
}

async function build() {
  const meta = await readJSON(F_META, []);
  const detail = await readJSON(F_DETAIL, {});
  const probe = await readJSON(F_PROBE, {});

  const items = [];
  const skipped = { semTitulo: 0, semPagina: 0, semPlay: 0, mp4Indisponivel: 0, semThumb: 0, duracaoInvalida: 0 };

  for (const it of meta) {
    const title = cleanText(it.title);
    if (!titleOK(title)) { skipped.semTitulo++; continue; }

    const d = detail[it.id];
    if (!d) { skipped.semPagina++; continue; }      /* página 403/deletada */
    if (!d.play) { skipped.semPlay++; continue; }   /* post sem player (galeria de fotos, embed morto) */

    /* o proxy busca a página e transmite o mp4: sem mp4 verificado, o item não entra */
    const mp4 = fixMp4(d.play);
    const p = probe[mp4];
    if (Object.keys(probe).length && !p?.ok) { skipped.mp4Indisponivel++; continue; }

    try { await fs.access(path.join(THUMB_DIR, `${it.id}.jpg`)); } catch { skipped.semThumb++; continue; }

    const rawDur = d.dur;
    const duration = saneDuration(rawDur);
    if (rawDur && !duration) skipped.duracaoInvalida++;

    const genres = (it.genres || []).filter(Boolean).slice(0, 5);
    const finalGenres = genres.length ? genres : ['Amador'];

    let desc = cleanText(it.desc || '');
    const pageDesc = cleanText(d.desc || '');
    const boiler = /(18 anos|maiores de idade|conte[úu]do adulto|adultos? apenas|idade para acessar|you must be 18|adults only)/i;
    if (pageDesc && (desc.length < 60 || boiler.test(desc))) desc = pageDesc;
    /* o Yoast corta a description com " […]" — não deixa o marcador no catálogo */
    desc = desc.replace(/\s*(?:\[…\]|\[\.\.\.\]|…+)\s*$/u, '').trim();

    items.push({
      id: `${key}-${it.id}`,
      source: key,
      title,
      desc: desc.slice(0, 320),
      date: it.date || null,
      link: it.link,
      thumb: `assets/thumbs/${key}/${it.id}.jpg`,
      duration,
      genres: finalGenres,
      models: (it.models || []).slice(0, 6),
      tags: (it.tags || []).slice(0, 8),
      primary: finalGenres[0],
      play: `/mp4?p=${encodeURIComponent(it.link)}`,
    });
  }

  const { items: uniq, duplicates } = dedupe(items);
  return saveCatalog(key, uniq, {
    label,
    site: SITE,
    postsLidos: meta.length,
    skipped,
    duplicates,
    playMode: 'proxy /mp4?p=<link>',
    nota: 'mp4 em videos.mixputaria.com exige referer https://www.mixputaria.com/ (hotlink Cloudflare)',
  });
}

export async function run({ pages = 3, withDuration = true } = {}) {
  await fs.mkdir(DIR, { recursive: true });
  await fs.mkdir(THUMB_DIR, { recursive: true });

  const maps = await phaseMaps();
  const meta = await phaseMeta(pages, maps);
  console.log(`  listados: ${meta.length}`);

  await phaseMedia(meta);

  const { cache: detail, falhas } = await phaseDetail(meta);
  const comMp4 = Object.values(detail).filter((d) => d.play).length;
  console.log(`  com mp4 extraído: ${comMp4}/${meta.length}`);

  /* probe antes das capas: só baixa thumb de quem realmente entra no catálogo */
  const probe = withDuration ? await phaseProbe(detail) : await readJSON(F_PROBE, {});
  await phaseThumbs(meta, detail, probe);

  const cat = await build();
  if (falhas) console.log(`  atenção: ${falhas} posts ficaram sem detalhe (rodar de novo completa)`);
  return cat;
}

/* `--build` do scrape.mjs chama build() */
export { build };
