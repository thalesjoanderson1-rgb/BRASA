/**
 * fonte genérica: sites WordPress
 *
 * Um único scraper para todos os sites WP do pipeline. Cada site é só configuração:
 *   - listagem: REST (`/wp-json/wp/v2/posts`) ou HTML (tema sem REST liberado)
 *   - play: JSON-LD VideoObject → <video>/<source> → iframe de player → regex solta
 *   - duração: JSON-LD (`duration`), meta/itemprop; nunca inventada
 *   - capa: media_details.sizes → JSON-LD thumbnailUrl → og:image
 *
 * Fases (todas retomáveis em `.cache/{key}/`):
 *   meta     → posts da listagem (id, título, link, gêneros, capa)
 *   detail   → página do post: play + duração + capa de fallback
 *   probe    → confere se o play toca no contexto do app (referer/origin do 127.0.0.1:5179)
 *   thumbs   → baixa `assets/thumbs/{key}/{id}.jpg`
 *   build    → `data/{key}.json`
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  UA, CACHE, THUMBS, DATA, get, getText, pool, readJSON, writeJSON,
  decode, stripTags, sleep, saveCatalog, cleanText,
  saneDuration, titleOK, dedupe, MAX_THUMB_BYTES,
} from '../lib.mjs';

const PER_PAGE = 100;

/* referer/origin que o app usa — é o que decide se um `play` toca de verdade */
const APP_ORIGIN = 'http://127.0.0.1:5179';

/* ---------- configuração por site ---------- */

export const SITES = {
  vazounudes: {
    label: 'Vazou Nudes',
    site: 'https://vazounudes.com',
    workers: 10,
    /* WAF da Hostinger derruba a conexão acima de ~6 req/s: vai devagar */
    gap: 900,
    mediaGap: 250,
  },
  mulherpelada: {
    label: 'Mulher Pelada',
    site: 'https://mulherpelada.blog',
    workers: 10,
    /* Cloudflare: rajada de ~8 req sem pausa devolve 403 em PÁGINA e em mídia.
       O `pace` é por host, então o gap segura a taxa mesmo com 10 workers.
       Medido: 40/40 @350ms e 60/60 @220ms de página; mídia vai mais devagar
       porque um 403 no probe é cacheado como "não toca" e perde o item. */
    gap: 300,
    mediaGap: 400,
  },
  xamadores: {
    label: 'X Amadores',
    site: 'https://xamadores.com',
    workers: 10,
    /* REST entrega o play pronto pra este tema */
    metaPlay: (post) => post.meta?.video_url || null,
    metaDuration: (post) => post.meta?.duration || null,
  },
  xsafadas: {
    label: 'X Safadas',
    site: 'https://xsafadas.net',
    workers: 10,
    listSite: 'https://www.xsafadas.net',
  },
  mixputaria: {
    label: 'Mix Putaria',
    site: 'https://mixputaria.com',
    workers: 10,
    listSite: 'https://www.mixputaria.com',
  },
  eromeporn: {
    label: 'Erome Porn',
    site: 'https://eromeporn.com',
    workers: 10,
  },
  pornobengala: {
    label: 'Pornobengala',
    site: 'https://pornobengala.com',
    workers: 10,
    listSite: 'https://www.pornobengala.com',
    /* o tema não usa JSON-LD contentUrl; o <source> é a fonte confiável */
    playHosts: /cdnv1\.pornobengala\.com$/i,
  },
  buceteiro: {
    label: 'Buceteiro',
    site: 'https://buceteiro.com',
    workers: 8,
    /* API bloqueada por Cloudflare (403 challenge): listagem vem do sitemap */
    mode: 'sitemap',
    sitemap: 'https://buceteiro.com/sitemap_index.xml',
  },
  /* OnlyFans / Privacy BR (capa, título, categorias via REST; URL da mídia derivada do slug) */
  vazadosporno: {
    label: 'Vazados Porno',
    site: 'https://vazadosporno.com',
    workers: 10,
    playHosts: /^hcdn\d+\.vazadosporno\.com$/i,
    metaPlay: (post) => {
      const slug = String(post.link || '').replace(/\/$/, '').split('/').pop();
      const y = String(post.date || '').slice(0, 4);
      const m = String(post.date || '').slice(5, 7);
      return slug && y && m ? `https://hcdn01.vazadosporno.com/_img_/${y}/${m}/${slug}/playlist.m3u8` : null;
    },
  },
  famosasnuas: {
    label: 'Famosas Nuas',
    site: 'https://famosasnuas.net',
    listSite: 'https://www.famosasnuas.net',
    workers: 10,
    playHosts: /^cdn\.famosasnuas\.net$/i,
  },
  xvideospacks: {
    label: 'Xvideos Packs',
    site: 'https://xvideospacks.com',
    workers: 10,
    playHosts: /^cdn1\.xvideospacks\.com$/i,
    /* CDN recusa Origin de browser: toca só pelo proxy local do app (/px/) */
    mediaProxy: { 'cdn1.xvideospacks.com': 'https://xvideospacks.com/' },
    metaPlay: (post) => {
      const slug = String(post.link || '').replace(/\/$/, '').split('/').pop();
      const y = String(post.date || '').slice(0, 4);
      return slug && y ? `https://cdn1.xvideospacks.com/${y}/${slug}/playlist.m3u8` : null;
    },
  },
};

const proxyable = (cfg, url = '') => {
  if (!cfg?.mediaProxy) return false;
  try {
    const host = new URL(url).host;
    return Object.prototype.hasOwnProperty.call(cfg.mediaProxy, host);
  } catch { return false; }
};

const cfgOf = (key) => {
  const cfg = SITES[key];
  if (!cfg) throw new Error(`site desconhecido: ${key}`);
  return cfg;
};

const apiOf = (cfg) => `${cfg.site}/wp-json/wp/v2`;
const headOf = (cfg) => ({
  'user-agent': UA,
  referer: `${cfg.listSite || cfg.site}/`,
  accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
  'accept-language': 'pt-BR,pt;q=0.9,en;q=0.8',
});

/* ---------- rede: ritmo por host + disjuntor quando o WAF bate ---------- */

const pace = new Map();       /* host → instante em que a próxima requisição pode sair */
const strikes = new Map();    /* host → falhas transitórias seguidas */

class Blocked extends Error {}

/* WPGEN_STRIKES=3 → desiste rápido (útil pra testar se o site ainda está bloqueando) */
const MAX_STRIKES = Math.max(1, Number(process.env.WPGEN_STRIKES) || 12);

async function paced(host, gapMs) {
  const now = Date.now();
  const at = Math.max(now, pace.get(host) || 0);
  pace.set(host, at + gapMs);
  if (at > now) await sleep(at - now);
}

/**
 * GET com status: 200 devolve texto; 404/410 é "não existe" (cacheável);
 * 403/429/503 e erros de rede são transitórios (NÃO cachear) com backoff.
 * Depois de várias falhas seguidas do mesmo host, aborta a fase inteira.
 */
async function fetchPage(url, headers, gapMs = 110, tries = 4) {
  const host = new URL(url).host;
  for (let i = 0; i < tries; i++) {
    await paced(host, gapMs);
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
      if (r.status === 200) {
        strikes.set(host, 0);
        return { status: 200, text: await r.text() };
      }
      if (r.status === 404 || r.status === 410) return { status: r.status, text: null };
      if (r.status !== 403 && r.status !== 429 && r.status !== 503) return { status: r.status, text: null };
      /* WAF/limite: pausa longa antes de insistir */
      const n = (strikes.get(host) || 0) + 1;
      strikes.set(host, n);
      await sleep(Math.min(20000, 1500 * n * (i + 1)));
      if (n >= MAX_STRIKES) throw new Blocked(`${host} está bloqueando (${r.status}) — pare e tente mais tarde`);
      continue;
    }

    await sleep(700 * (i + 1));
  }
  return { status: 0, text: null };
}

/* mesma política do fetchPage, mas devolve bytes (capas) */
async function fetchBinary(url, headers, gapMs = 110, tries = 3) {
  const host = new URL(url).host;
  for (let i = 0; i < tries; i++) {
    await paced(host, gapMs);
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 25000);
    let r = null;
    try {
      r = await fetch(url, { headers, signal: ctrl.signal, redirect: 'follow' });
    } catch {
      /* rede */
    } finally {
      clearTimeout(to);
    }
    if (r) {
      if (r.ok) return { status: r.status, buf: Buffer.from(await r.arrayBuffer()) };
      if (r.status === 404 || r.status === 410) return { status: r.status, buf: null };
      await sleep(Math.min(20000, 2000 * (i + 1)));
      continue;
    }
    await sleep(600 * (i + 1));
  }
  return { status: 0, buf: null };
}

/* ---------- extração de play / duração / capa ---------- */

/* URLs de prévia nunca entram */
const REJECT = /(_trailer|trailer_|-trailer|preview\.|_preview|\/preview|#0#|#1#|blank\.mp4|\.jpe?g|\.png|\.webp|\.vtt|\.gif)/i;

const isMedia = (u = '') => /^https?:\/\//i.test(u) && /\.(mp4|m3u8)(\?|#|$)/i.test(u);
const usable = (u) => !!u && isMedia(u) && !REJECT.test(u);

function isoDur(value) {
  if (value == null) return null;
  const s = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const m = /P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?/i.exec(s);
  if (!m) return null;
  const [, d, h, mi, se] = m;
  const total = (+d || 0) * 86400 + (+h || 0) * 3600 + (+mi || 0) * 60 + (+se || 0);
  return total > 0 ? total : null;
}

const ldBlocks = (html) => [...html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);

function ldVideo(html) {
  for (const raw of ldBlocks(html)) {
    let json;
    try { json = JSON.parse(raw); } catch { continue; }
    const nodes = Array.isArray(json) ? json : (json['@graph'] || [json]);
    for (const node of nodes) {
      if (!node || node['@type'] !== 'VideoObject') continue;
      return node;
    }
  }
  return null;
}

const metaContent = (html, want) => {
  const meta = [...html.matchAll(/<meta\b[^>]*>/gi)].map((m) => m[0]);
  for (const tag of meta) {
    const prop = /(?:property|name)=["']([^"']+)["']/i.exec(tag)?.[1];
    if (!prop || !want.test(prop)) continue;
    const content = /content=["']([^"']+)["']/i.exec(tag)?.[1];
    if (content) return decode(content);
  }
  return null;
};

const ogImage = (html) => metaContent(html, /^(og:image|twitter:image)$/i);

/* parâmetros base64 (clean-tube-player usa `?q=` com o HTML do <video>) */
function base64Params(html) {
  const out = [];
  for (const m of html.matchAll(/\b(?:q|data|v|src)=("?)([A-Za-z0-9+/=_-]{40,})\1/g)) {
    if (/^https?:/i.test(m[2])) continue;
    const decoded = Buffer.from(m[2].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    if (/<video|<source|https?:\/\//i.test(decoded)) out.push(decoded);
  }
  return out;
}

function tagsPlay(html, baseUrl) {
  const candidates = [];
  for (const m of html.matchAll(/<source\b[^>]*>/gi)) {
    const src = /\bsrc=["']([^"']+)["']/i.exec(m[0])?.[1];
    if (src) candidates.push(src);
  }
  for (const m of html.matchAll(/<video\b[^>]*>/gi)) {
    const src = /\b(?:data-)?src=["']([^"']+)["']/i.exec(m[0])?.[1];
    if (src) candidates.push(src);
  }
  for (const m of html.matchAll(/\b(?:file|video_url|source|src)\s*[:=]\s*["'](https?:\/\/[^"']+\.(?:mp4|m3u8)[^"']*)["']/gi)) {
    candidates.push(m[1]);
  }
  return candidates
    .map((u) => { try { return new URL(u, baseUrl).href; } catch { return null; } })
    .filter(usable);
}

const firstIframe = (html) => {
  for (const m of html.matchAll(/<iframe\b[^>]*>/gi)) {
    const src = /\bsrc=["']([^"']+)["']/i.exec(m[0])?.[1];
    if (src && /player|embed|iframe|video/i.test(src)) return decode(src);
  }
  return null;
};

/**
 * Extrai play/duração/capa de uma página.
 * Devolve `{ play, dur, thumb, iframe }`; `iframe` só é preenchido quando não
 * achamos mídia e existe um player externo (quem chama decide buscar).
 */
function extract(html, baseUrl, cfg = {}) {
  const ld = ldVideo(html);
  const dur = isoDur(ld?.duration)
    || isoDur(/itemprop=["']duration["'][^>]*content=["']([^"']+)["']/i.exec(html)?.[1])
    || null;

  const thumbRaw = Array.isArray(ld?.thumbnailUrl) ? ld.thumbnailUrl[0] : ld?.thumbnailUrl;
  const thumb = decode(thumbRaw || ogImage(html) || '');
  const desc = stripTags(ld?.description || metaContent(html, /^(og:description|description|twitter:description)$/i) || '');

  const loose = [...new Set(html.match(/https?:\/\/[^"'\s<>\\]+\.(?:mp4|m3u8)[^"'\s<>\\]*/gi) || [])]
    .map((u) => u.replace(/\\\//g, '/'))
    .filter(usable);

  const prefer = (list) => {
    if (!list.length) return null;
    if (cfg.playHosts) {
      const hit = list.find((u) => {
        try { return cfg.playHosts.test(new URL(u).host); } catch { return false; }
      });
      if (hit) return hit;
    }
    /* mp4 antes de HLS: HLS exige CORS no hls.js */
    return list.find((u) => /\.mp4(\?|#|$)/i.test(u)) || list[0];
  };

  const ldPlay = usable(ld?.contentUrl) ? ld.contentUrl : null;
  if (ldPlay) return { play: ldPlay, dur, thumb, desc, iframe: null };

  const tagged = prefer(tagsPlay(html, baseUrl));
  if (tagged) return { play: tagged, dur, thumb, desc, iframe: null };

  for (const decoded of base64Params(html)) {
    const p = prefer(tagsPlay(decoded, baseUrl)) || prefer((decoded.match(/https?:\/\/[^"'\s<>\\]+\.(?:mp4|m3u8)[^"'\s<>\\]*/gi) || []).filter(usable));
    if (p) return { play: p, dur, thumb, desc, iframe: null };
  }

  const loosePlay = prefer(loose);
  const iframe = firstIframe(html);
  if (loosePlay) return { play: loosePlay, dur, thumb, desc, iframe };
  return { play: null, dur, thumb, desc, iframe };
}

/* ---------- fases ---------- */

export function source(key) {
  const cfg = cfgOf(key);
  const dir = path.join(CACHE, key);
  const files = {
    meta: path.join(dir, 'meta.json'),
    info: path.join(dir, 'meta.info.json'),
    detail: path.join(dir, 'detail.json'),
    probe: path.join(dir, 'probe.json'),
    maps: path.join(dir, 'maps.json'),
    media: path.join(dir, 'media.json'),
  };
  const thumbDir = path.join(THUMBS, key);
  const HEAD = headOf(cfg);

  const MODEL_TAX = /^(modelos?|models?|actors?|atrizes?|ts2_modelo|modelo_porno|pornstars?)$/i;

  /* ---------- mapas de taxonomia / mídia (evita baixar `_embed`, ~20x menor) ---------- */

  const mapsCache = { data: null };
  async function loadMaps() {
    if (mapsCache.data) return mapsCache.data;
    const cached = await readJSON(files.maps, null);
    if (cached?.categories) { mapsCache.data = cached; return cached; }

    const out = { categories: {}, tags: {}, models: {}, taxonomies: [], at: new Date().toISOString() };

    /* taxonomias com cara de "modelo/atriz" (o rest_base muda de site pra site) */
    const taxRaw = await fetchPage(`${apiOf(cfg)}/taxonomies`, HEAD, 300);
    if (taxRaw.text) {
      try {
        const tax = JSON.parse(taxRaw.text);
        for (const [name, t] of Object.entries(tax || {})) {
          if (!MODEL_TAX.test(String(t.rest_base || name))) continue;
          out.taxonomies.push(String(t.rest_base || name));
        }
      } catch { /* segue sem modelos */ }
    }

    const grab = async (path, cap = 25) => {
      const map = {};
      for (let p = 1; p <= cap; p++) {
        const r = await fetchPage(`${apiOf(cfg)}/${path}?per_page=100&page=${p}&_fields=id,name`, HEAD, 250);
        if (!r.text) break;
        let arr;
        try { arr = JSON.parse(r.text); } catch { break; }
        if (!Array.isArray(arr) || !arr.length) break;
        for (const t of arr) map[t.id] = decode(t.name || '').trim();
        if (arr.length < 100) break;
      }
      return map;
    };

    out.categories = await grab('categories');
    out.tags = await grab('tags', 20);
    for (const tax of out.taxonomies) out.models[tax] = await grab(tax, 12);

    await writeJSON(files.maps, out);
    mapsCache.data = out;
    console.log(`  taxonomias: ${Object.keys(out.categories).length} categorias · ${Object.keys(out.tags).length} tags · modelos: ${out.taxonomies.join(',') || '—'}`);
    return out;
  }

  const mediaCache = { data: null };
  async function loadMedia() {
    if (!mediaCache.data) mediaCache.data = await readJSON(files.media, {});
    return mediaCache.data;
  }

  async function fetchMedia(ids) {
    const cache = await loadMedia();
    const missing = ids.filter((id) => cache[id] === undefined);
    for (let i = 0; i < missing.length; i += 100) {
      const chunk = missing.slice(i, i + 100);
      try {
        const r = await fetchPage(`${apiOf(cfg)}/media?include=${chunk.join(',')}&per_page=100&_fields=id,source_url,media_details`, HEAD, 200);
        if (!r.text) continue;
        const arr = JSON.parse(r.text);
        for (const m of arr) {
          const sizes = m.media_details?.sizes || {};
          const pick = ['medium', 'thumbnail', 'post-thumbnail', 'wpst_thumb_medium', 'ts2_thumb', 'large']
            .map((k) => sizes[k]?.source_url)
            .filter(Boolean);
          cache[m.id] = { u: [...new Set(pick)], s: m.source_url || null };
        }
        for (const id of chunk) if (cache[id] === undefined) cache[id] = null;   /* id sem mídia */
      } catch { /* tenta na próxima run */ }
    }
    await writeJSON(files.media, cache);
    return cache;
  }

  const thumbOf = (post, media) => {
    const m = post.mid ? media[post.mid] : null;
    return { thumbUrls: m?.u || [], thumbUrl: m?.u?.[0] || m?.s || null };
  };


  async function phaseMeta(pagesWanted) {
    const cached = await readJSON(files.meta, []);
    const items = Array.isArray(cached) ? cached : [];
    const info = await readJSON(files.info, {});
    if (info.complete) {
      /* catálogo já completo: checa as páginas mais novas e só anexa o que ainda não existe */
      const refreshPages = Math.max(1, Number(process.env.WPGEN_REFRESH_PAGES) || (pagesWanted === Infinity ? 4 : pagesWanted));
      const maps = await loadMaps();
      const seenR = new Set(items.map((it) => it.id));
      const fieldsR = ['id', 'date', 'link', 'title', 'excerpt', 'categories', 'tags', 'featured_media', ...(cfg.metaPlay ? ['meta'] : []), ...maps.taxonomies].join(',');
      const fresh = [];
      let stop = false;

      for (let p = 1; p <= refreshPages && !stop; p++) {
        const r = await fetchPage(`${apiOf(cfg)}/posts?per_page=${PER_PAGE}&page=${p}&_fields=${encodeURIComponent(fieldsR)}&orderby=date&order=desc`, HEAD, 250);
        if (!r.text) break;
        let posts;
        try { posts = JSON.parse(r.text); } catch { break; }
        if (!Array.isArray(posts) || !posts.length) break;

        let novosNaPagina = 0;
        for (const post of posts) {
          if (seenR.has(String(post.id))) continue;
          seenR.add(String(post.id));
          novosNaPagina++;
          const genres = (post.categories || []).map((id) => maps.categories[id]).filter(Boolean);
          const tags = (post.tags || []).map((id) => maps.tags[id]).filter(Boolean);
          const models = maps.taxonomies.flatMap((tax) => (post[tax] || []).map((id) => maps.models[tax]?.[id])).filter(Boolean);
          fresh.push({
            id: String(post.id),
            title: stripTags(post.title?.rendered || ''),
            desc: stripTags(post.excerpt?.rendered || ''),
            date: post.date || null,
            link: post.link,
            mid: post.featured_media || null,
            thumbUrl: null,
            thumbUrls: [],
            genres: [...new Set(genres)].slice(0, 5),
            models: [...new Set(models)].slice(0, 6),
            tags: [...new Set(tags)].slice(0, 8),
            play: cfg.metaPlay ? (cfg.metaPlay(post) || null) : null,
            dur: cfg.metaDuration ? (cfg.metaDuration(post) || null) : null,
          });
        }
        if (!novosNaPagina) stop = true; /* página sem novidade = já alcançou o que havia */
      }

      if (fresh.length) {
        items.push(...fresh);
        const mediaMap = await fetchMedia([...new Set(fresh.map((it) => it.mid).filter(Boolean))]);
        for (const it of fresh) {
          if (!it.mid) continue;
          const m = mediaMap[it.mid];
          if (!m) continue;
          it.thumbUrls = m.u;
          it.thumbUrl = m.u[0] || m.s || null;
        }
        info.total = (Number(info.total) || items.length - fresh.length) + fresh.length;
        await writeJSON(files.meta, items);
        await writeJSON(files.info, info);
      }
      console.log(`  metadados: ${items.length} posts (${fresh.length} novos)`);
      return items;
    }

    if (cfg.mode === 'sitemap') {
      await phaseMetaSitemap(items, info);
      return items;
    }

    const seen = new Set(items.map((it) => it.id));
    const maxPage = pagesWanted === Infinity ? 1000 : pagesWanted;
    const done = new Set(info.pages || []);

    const maps = await loadMaps();
    const media = await loadMedia();

    /* campos pedidos à mão: `_embed` fazia cada página pesar ~7 MB */
    const fields = [
      'id', 'date', 'link', 'title', 'excerpt', 'categories', 'tags', 'featured_media',
      ...(cfg.metaPlay ? ['meta'] : []),
      ...maps.taxonomies,
    ].join(',');

    const absorb = (posts) => {
      for (const post of posts) {
        if (seen.has(post.id)) continue;
        seen.add(post.id);

        const genres = (post.categories || []).map((id) => maps.categories[id]).filter(Boolean);
        const tags = (post.tags || []).map((id) => maps.tags[id]).filter(Boolean);
        const models = maps.taxonomies.flatMap((tax) => (post[tax] || []).map((id) => maps.models[tax]?.[id])).filter(Boolean);

        items.push({
          id: String(post.id),
          title: stripTags(post.title?.rendered || ''),
          desc: stripTags(post.excerpt?.rendered || ''),
          date: post.date || null,
          link: post.link,
          mid: post.featured_media || null,
          thumbUrl: null,
          thumbUrls: [],
          genres: [...new Set(genres)].slice(0, 5),
          models: [...new Set(models)].slice(0, 6),
          tags: [...new Set(tags)].slice(0, 8),
          play: cfg.metaPlay ? (cfg.metaPlay(post) || null) : null,
          dur: cfg.metaDuration ? (cfg.metaDuration(post) || null) : null,
        });
      }
    };

    const pageUrl = (p) => `${apiOf(cfg)}/posts?per_page=${PER_PAGE}&page=${p}&_fields=${encodeURIComponent(fields)}&orderby=date&order=desc`;

    /* a primeira página define o total; as outras vão em paralelo (4 por vez) */
    await paced(new URL(pageUrl(1)).host, 400);
    const first = await get(pageUrl(1), HEAD);
    if (!first) throw new Error('listagem não abriu');

    const total = Number(first.headers.get('x-wp-total')) || null;
    const totalPages = Number(first.headers.get('x-wp-totalpages')) || 1;
    if (total) info.total = total;

    absorb(await first.json());
    done.add(1);

    const last = Math.min(totalPages, maxPage);
    const rest = Array.from({ length: Math.max(0, last - 1) }, (_, i) => i + 2).filter((p) => !done.has(p));
    console.log(`  páginas: ${last}${done.size > 1 ? ` · ${done.size - 1} já em cache` : ''}`);

    let sinceSave = 0;
    await pool(rest, 4, async (p) => {
      await paced(new URL(pageUrl(p)).host, cfg.gap ?? 110);
      const r = await get(pageUrl(p), HEAD);
      if (!r) return;
      let posts;
      try { posts = await r.json(); } catch { return; }
      if (!Array.isArray(posts)) return;
      absorb(posts);
      done.add(p);
      process.stdout.write(`\r  metadados: ${items.length} posts · página ${done.size}/${last}   `);
      if (++sinceSave >= 5) { info.pages = [...done]; await writeJSON(files.meta, items); await writeJSON(files.info, info); sinceSave = 0; }
    }, null);

    process.stdout.write('\n');

    /* capas em lote: uma requisição de /media a cada 100 posts */
    const mids = [...new Set(items.map((it) => it.mid).filter(Boolean))];
    const semCapa = items.filter((it) => !it.thumbUrl).length;
    if (mids.length) {
      const mediaMap = await fetchMedia(mids);
      for (const it of items) {
        if (it.thumbUrl || !it.mid) continue;
        const m = mediaMap[it.mid];
        if (!m) continue;
        it.thumbUrls = m.u;
        it.thumbUrl = m.u[0] || m.s || null;
      }
      console.log(`  capas resolvidas: ${items.length - items.filter((it) => !it.thumbUrl).length}/${items.length}${semCapa ? ` (antes ${items.length - semCapa})` : ''}`);
    }

    if (done.size >= totalPages) info.complete = true;
    info.pages = [...done];
    await writeJSON(files.meta, items);
    await writeJSON(files.info, info);
    return items;
  }

  /* listagem por sitemap (tema com REST bloqueado: buceteiro) */
  async function phaseMetaSitemap(items, info) {
    const seen = new Set(items.map((it) => it.id));
    const index = await fetchPage(cfg.sitemap, HEAD, 400);
    if (!index.text) throw new Error('sitemap não abriu');

    const maps = [...index.text.matchAll(/<loc>([^<]+)<\/loc>/g)]
      .map((m) => decode(m[1]))
      .filter((u) => /post-sitemap|video-sitemap/i.test(u));
    console.log(`  sitemaps: ${maps.length}`);

    let done = 0;
    await pool(maps, 6, async (mapUrl) => {
      const res = await fetchPage(mapUrl, HEAD, 300);
      const xml = res.text;
      if (!xml) return;
      const lastmod = /<lastmod>([^<]+)<\/lastmod>/i.exec(xml)?.[1] || null;
      for (const m of xml.matchAll(/<loc>([^<]+)<\/loc>/g)) {
        const link = decode(m[1]);
        const slug = link.replace(/\/$/, '').split('/').pop();
        if (!slug || seen.has(slug)) continue;
        seen.add(slug);
        items.push({ id: slug, link, title: '', desc: '', date: lastmod, thumbUrl: null, thumbUrls: [], genres: [], models: [], tags: [], play: null, dur: null });
      }
      process.stdout.write(`\r  sitemap: ${++done}/${maps.length} · ${items.length} links   `);
      if (done % 4 === 0) await writeJSON(files.meta, items);
    }, null);

    process.stdout.write('\n');
    info.total = items.length;
    await writeJSON(files.meta, items);
    await writeJSON(files.info, info);
  }

  async function phaseDetail(items) {
    const cache = await readJSON(files.detail, {});
    const pending = items.filter((it) => cache[it.id] === undefined);
    if (!pending.length) {
      console.log(`  detalhes em cache: ${Object.keys(cache).length}`);
      return cache;
    }
    console.log(`  detalhes faltando: ${pending.length}`);

    let sinceSave = 0;
    let failed = 0;
    const save = async () => { await writeJSON(files.detail, cache); sinceSave = 0; };

    try {
      await pool(pending, cfg.workers, async (it) => {
        const res = await fetchPage(it.link, { ...HEAD, referer: `${cfg.site}/` }, cfg.gap ?? 110);
        const html = res.text;
        if (!html) {
          /* 404/410: post saiu do ar (cacheia vazio); falha transitória: tenta de novo na próxima run */
          if (res.status === 404 || res.status === 410) cache[it.id] = { play: '', dur: null, thumb: '', desc: '' };
          else failed++;
          return;
        }
        let ex = extract(html, it.link, cfg);
        if (!ex.play && ex.iframe) {
          const frame = await fetchPage(ex.iframe, { ...HEAD, referer: it.link }, cfg.gap ?? 110);
          if (frame.text) {
            const inner = extract(frame.text, ex.iframe, cfg);
            ex = { play: inner.play, dur: inner.dur || ex.dur, thumb: inner.thumb || ex.thumb, desc: inner.desc || ex.desc };
          }
        }
        /* listagem por sitemap: título/descrição/data vêm da página */
        if (!it.title) {
          const og = metaContent(html, /^og:title$/i);
          const h1 = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1];
          const t = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || '';
          it.title = stripTags(og || h1 || t.split(/[|–-]/)[0] || '');
        }
        if (!it.date) it.date = /"datePublished"\s*:\s*"([^"]+)"/.exec(html)?.[1] || null;
        if (!it.desc) it.desc = ex.desc || '';
        if (!it.genres?.length) {
          it.genres = [...new Set([...html.matchAll(/\/(?:category|categoria)\/([a-z0-9-]+)\//gi)].map((m) => m[1].replace(/-/g, ' ')))].slice(0, 3);
        }
        cache[it.id] = { play: ex.play || '', dur: ex.dur ?? null, thumb: ex.thumb || '', desc: ex.desc || '' };
        if (++sinceSave >= 100) { await save(); await writeJSON(files.meta, items); }
      }, 'detalhes');
    } finally {
      await save();
      await writeJSON(files.meta, items);
    }

    if (failed) console.log(`  detalhes com falha transitória (tenta de novo): ${failed}`);
    return cache;
  }

  /* o play toca no app? (referer/origin do servidor local + Range) */
  async function phaseProbe(items, detail) {
    const cache = await readJSON(files.probe, {});
    const urls = [...new Set(items.map((it) => (it.play || detail[it.id]?.play || '')).filter(Boolean))];
    const pending = urls.filter((u) => cache[u] === undefined && !proxyable(cfg, u));
    if (!pending.length) {
      console.log(`  probe em cache: ${urls.length}`);
      return cache;
    }
    console.log(`  probe faltando: ${pending.length}`);

    let sinceSave = 0;
    let forbidden = 0;
    let retry = 0;
    const save = async () => { await writeJSON(files.probe, cache); sinceSave = 0; };

    try {
      await pool(pending, 8, async (url) => {
        await paced(new URL(url).host, cfg.mediaGap ?? 110);
        const r = await probeUrl(url, cfg);
        if (!r.s) { retry++; return; }          /* rede: não cacheia, tenta na próxima */
        cache[url] = r;
        if (r.s === 403) {
          if (++forbidden >= 10) throw new Blocked('mídia do site está devolvendo 403 em série — abortei pra não marcar item bom como morto');
        } else forbidden = 0;
        if (++sinceSave >= 500) await save();
      }, 'probe');
    } finally {
      await save();
    }

    if (retry) console.log(`  probe sem resposta (tenta de novo): ${retry}`);
    return cache;
  }

  async function phaseThumbs(items, detail, probe) {
    /* só baixa capa de quem tem play válido — não gasta banda com o que não entra */
    const todo = [];
    let foraDoAr = 0;
    for (const it of items) {
      const play = it.play || detail[it.id]?.play || '';
      const p = play && probe[play];
      if (!proxyable(cfg, play) && (!p?.ok || p.referer)) continue;
      try { await fs.access(path.join(thumbDir, `${it.id}.jpg`)); } catch { todo.push(it); }
    }
    console.log(`  thumbs faltando: ${todo.length}`);

    let big = 0;
    try {
      await pool(todo, 10, async (it) => {
        const candidates = [...new Set([it.thumbUrl, ...(it.thumbUrls || []), detail[it.id]?.thumb].filter(Boolean))].slice(0, 3);
        let best = null;
        for (const url of candidates) {
          const res = await fetchBinary(url, { ...HEAD, referer: `${cfg.site}/` }, cfg.mediaGap ?? 110);
          if (res.status === 403) { if (++foraDoAr >= 10) throw new Blocked('capas bloqueadas em série (403) — abortei'); }
          if (!res.buf || res.buf.length < 500) continue;
          if (!best || res.buf.length < best.length) best = res.buf;
          if (res.buf.length <= MAX_THUMB_BYTES) break;
        }
        if (!best) return;
        if (best.length > MAX_THUMB_BYTES) big++;
        await fs.writeFile(path.join(thumbDir, `${it.id}.jpg`), best);
      }, 'thumbs');
    } catch (e) {
      if (!(e instanceof Blocked)) throw e;
      console.log(`  ${e.message}`);
    }
    if (big) console.log(`  thumbs >200KB: ${big}`);
  }

  async function build() {
    const meta = await readJSON(files.meta, []);
    const detail = await readJSON(files.detail, {});
    const probe = await readJSON(files.probe, {});
    const info = await readJSON(files.info, {});

    const items = [];
    const skipped = { semPlay: 0, playBloqueado: 0, referenciaBloqueada: 0, semThumb: 0, semTitulo: 0, duracaoInvalida: 0 };
    const hostsBloqueados = {};

    for (const it of meta) {
      const title = cleanText(it.title);
      if (!titleOK(title)) { skipped.semTitulo++; continue; }

      let play = it.play || detail[it.id]?.play || '';
      if (!play) { skipped.semPlay++; continue; }

      if (proxyable(cfg, play)) {
        /* host que recusa Origin de browser: vai pelo proxy local do app (/px/) */
        try {
          const u = new URL(play);
          play = `/px/${u.host}${u.pathname}${u.search}`;
        } catch { /* mantém a url original */ }
      } else {
        const p = probe[play];
        /* só entra o que toca no app: sem 403/404 e sem depender de referer do site */
        if (!p?.ok || p.referer) {
          if (p?.referer) skipped.referenciaBloqueada++;
          else skipped.playBloqueado++;
          try { hostsBloqueados[new URL(play).host] = (hostsBloqueados[new URL(play).host] || 0) + 1; } catch {}
          continue;
        }
      }

      try { await fs.access(path.join(thumbDir, `${it.id}.jpg`)); } catch { skipped.semThumb++; continue; }

      const rawDur = it.dur ?? detail[it.id]?.dur ?? null;
      const duration = saneDuration(rawDur);
      if (rawDur && !duration) skipped.duracaoInvalida++;

      const genres = (it.genres || []).map((g) => String(g).trim()).filter(Boolean).slice(0, 5);
      const finalGenres = genres.length ? genres : ['Amador'];

      const boiler = /(18 anos|maiores de idade|conte[úu]do adulto|adultos? apenas|idade para acessar|you must be 18|adults only)/i;
      let desc = cleanText(it.desc || '');
      const descPage = cleanText(detail[it.id]?.desc || '');
      if (descPage && (desc.length < 60 || boiler.test(desc))) desc = descPage;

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
        play,
      });
    }

    const { items: uniq, duplicates } = dedupe(items);

    /* nada novo e já existe catálogo: não zera o arquivo (site bloqueado, cache vazio etc.) */
    if (!uniq.length) {
      const prev = await readJSON(path.join(DATA, `${key}.json`), null);
      if (prev?.items?.length) {
        console.log(`⚠ nada válido nesta rodada — mantive data/${key}.json com ${prev.items.length} itens`);
        return prev;
      }
    }

    return saveCatalog(key, uniq, {
      label: cfg.label,
      site: cfg.site,
      totalSite: info.total || meta.length,
      postsLidos: meta.length,
      skipped,
      duplicates,
      hostsBloqueados,
    });
  }

  async function run({ pages = 3, withDuration = true, withDetail = true } = {}) {
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(thumbDir, { recursive: true });

    const meta = await phaseMeta(pages);
    console.log(`  listados: ${meta.length}`);

    /* se o WAF do site barrar no meio, aproveita o que já está em cache */
    let detail = {};
    if (withDetail) {
      try {
        detail = await phaseDetail(meta);
      } catch (e) {
        if (!(e instanceof Blocked)) throw e;
        console.log(`  ${e.message}`);
        detail = await readJSON(files.detail, {});
      }
    } else {
      detail = await readJSON(files.detail, {});
      console.log(`  detalhes do cache (--no-detail): ${Object.keys(detail).length}`);
    }

    const withPlay = meta.filter((it) => it.play || detail[it.id]?.play).length;
    console.log(`  com play extraído: ${withPlay}/${meta.length}`);

    let probe = {};
    try {
      probe = await phaseProbe(meta, detail);
    } catch (e) {
      if (!(e instanceof Blocked)) throw e;
      console.log(`  ${e.message}`);
      probe = await readJSON(files.probe, {});
    }

    await phaseThumbs(meta, detail, probe);
    return build();
  }

  return { key, label: cfg.label, run, build };
}

/* ---------- probe de mídia ---------- */

const PROBE_HEAD = {
  'user-agent': UA,
  referer: `${APP_ORIGIN}/`,
  origin: APP_ORIGIN,
  accept: '*/*',
  'accept-language': 'pt-BR,pt;q=0.9,en;q=0.8',
  'sec-fetch-site': 'cross-site',
  'sec-fetch-mode': 'no-cors',
  'sec-fetch-dest': 'video',
  range: 'bytes=0-1023',
};

async function probeOnce(url, headers) {
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(url, { headers, signal: ctrl.signal, redirect: 'follow' });
    const ct = String(r.headers.get('content-type') || '');
    const cors = r.headers.get('access-control-allow-origin') || null;
    const okStatus = r.status === 200 || r.status === 206;
    const okType = /^(video\/|application\/(vnd\.apple\.mpegurl|x-mpegurl)|application\/octet-stream|binary\/)/i.test(ct) || ct === '';
    if (r.body) { try { await r.arrayBuffer(); } catch {} }
    return { s: r.status, ct, cors, ok: okStatus && okType };
  } catch (e) {
    return { s: 0, ct: '', cors: null, ok: false, err: e.message };
  } finally {
    clearTimeout(to);
  }
}

/**
 * O `play` só entra no catálogo se tocar no contexto do app.
 * Se falhar, tenta de novo com o referer do site pra saber se é hotlink
 * (item continua inválido — o browser não consegue forjar referer).
 */
export async function probeUrl(url, cfg = {}) {
  /* duas tentativas "como o app" antes de culpar hotlink: o WAF do site
     devolve 403 intermitente e isso não pode virar item descartado */
  for (let i = 0; i < 2; i++) {
    const r = await probeOnce(url, PROBE_HEAD);
    if (r.ok) return { ...r, referer: false };
    if (r.s === 404 || r.s === 410) return { ...r, referer: false };
    await sleep(1500);
  }

  const site = cfg.site || `https://${new URL(url).host}`;
  const second = await probeOnce(url, { ...PROBE_HEAD, referer: `${site}/`, origin: site });
  if (second.ok) return { ...second, referer: true };

  return { ...second, referer: false };
}
