/**
 * fonte: eromeporn.com — WordPress REST (listagem) + página do post (play/duração)
 *
 * O tema não deixa o mp4 na REST (`content.rendered` só tem o vídeo em parte dos
 * posts): o play confiável vem do JSON-LD `VideoObject.contentUrl` da página.
 *
 * Peculiaridades do site:
 *   - o WAF da Hostinger devolve 403 "Reputation:IP" pro IPv4 desta máquina;
 *     o IPv6 passa — por isso forçamos `ipv6first` só neste scraper.
 *   - o mp4 real é servido por `speed.eromeporn.com` (o `eromeporn.com/...mp4`
 *     responde 302 pra lá quando o cache do Cloudflare não tem o arquivo).
 *     O `play` do catálogo usa o host da CDN, que responde 206 direto.
 *   - capas: `media_details.sizes.medium` (PNG retrato) → thumbnail → og:image.
 *
 * Fases (retomáveis em `.cache/eromeporn/`):
 *   meta    → posts da listagem (id, título, link, gêneros, capa)
 *   plays   → mp4 que por acaso esteja na REST (fallback barato)
 *   detail  → página do post: play + duração + capa/descrição de apoio
 *   thumbs  → baixa `assets/thumbs/eromeporn/{id}.jpg`
 *   probe   → confere se o play toca no contexto do app (referer/origin do 127.0.0.1:5179)
 *   build   → `data/eromeporn.json`
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import dns from 'node:dns';
import {
  UA, CACHE, THUMBS, readJSON, writeJSON,
  decode, stripTags, sleep, saveCatalog, cleanText,
  saneDuration, titleOK, dedupe, MAX_THUMB_BYTES,
} from '../lib.mjs';

/* lib.mjs fixa ipv4first; aqui o IPv4 é justamente o bloqueado */
dns.setDefaultResultOrder('ipv6first');

export const key = 'eromeporn';
export const label = 'Erome Porn';

const SITE = 'https://eromeporn.com';
const API = `${SITE}/wp-json/wp/v2`;
const CDN = 'https://speed.eromeporn.com';
const PER_PAGE = 100;

/* referer/origin que o app usa — é o que decide se um `play` toca de verdade */
const APP_ORIGIN = 'http://127.0.0.1:5179';

const HEAD = {
  'user-agent': UA,
  referer: `${SITE}/`,
  accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
  'accept-language': 'pt-BR,pt;q=0.9,en;q=0.8',
};

const DIR = path.join(CACHE, key);
const F_META = path.join(DIR, 'meta.json');
const F_INFO = path.join(DIR, 'meta.info.json');
const F_MAPS = path.join(DIR, 'maps.json');
const F_MEDIA = path.join(DIR, 'media.json');
const F_PLAYS = path.join(DIR, 'plays.json');
const F_DETAIL = path.join(DIR, 'detail.json');
const F_PROBE = path.join(DIR, 'probe.json');
const THUMB_DIR = path.join(THUMBS, key);

/* ---------- rede: ritmo por host + disjuntor quando o WAF bate ---------- */

const pace = new Map();
const strikes = new Map();

class Blocked extends Error {}

/* WAF da Hostinger: 12 falhas seguidas do mesmo host = melhor parar e retomar */
const MAX_STRIKES = Math.max(1, Number(process.env.EROME_STRIKES) || 12);

async function paced(host, gapMs) {
  const now = Date.now();
  const at = Math.max(now, pace.get(host) || 0);
  pace.set(host, at + gapMs);
  if (at > now) await sleep(at - now);
}

/**
 * GET com status: 200/206 devolve corpo; 404/410 é "não existe" (cacheável);
 * 403/429/503 e erro de rede são transitórios (NÃO cachear) com backoff.
 * 206 só interessa pro probe (bytes), então `as` decide texto ou Buffer.
 */
async function request(url, headers, { gapMs = 160, tries = 4, as = 'text', soft403 = false } = {}) {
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
      if (r.status === 200 || r.status === 206) {
        strikes.set(host, 0);
        const range = r.headers.get('content-range') || '';
        const total = Number(range.split('/')[1]) || Number(r.headers.get('content-length')) || 0;
        return {
          status: r.status,
          headers: r.headers,
          total,
          body: as === 'bytes' ? Buffer.from(await r.arrayBuffer()) : await r.text(),
        };
      }
      if (r.status === 404 || r.status === 410) return { status: r.status, headers: r.headers, total: 0, body: null };

      /* páginas do WAF devolvem 403 "Reputation:IP" em episódios: o chamador
       * decide esperar (soft403) em vez de condenar o item */
      if (r.status === 403 && soft403) return { status: 403, headers: r.headers, total: 0, body: null };

      if (r.status !== 403 && r.status !== 429 && r.status !== 503) return { status: r.status, headers: r.headers, total: 0, body: null };

      const n = (strikes.get(host) || 0) + 1;
      strikes.set(host, n);
      if (n >= MAX_STRIKES) throw new Blocked(`${host} está bloqueando (${r.status}) — pare e retome depois`);
      await sleep(Math.min(45000, 2500 * n * (i + 1)));
      continue;
    }

    await sleep(700 * (i + 1));
  }
  return { status: 0, headers: null, total: 0, body: null };
}

/* pool que NÃO engole erro: o primeiro Blocked derruba a fase (o que já foi
 * feito está salvo; o resto retoma na próxima run) */
async function runPool(items, limit, worker, label) {
  let cursor = 0;
  let done = 0;
  let failed = null;
  const total = items.length;
  const started = Date.now();
  const runners = Array.from({ length: Math.min(limit, total) }, async () => {
    while (cursor < items.length && !failed) {
      const i = cursor++;
      try {
        await worker(items[i], i);
      } catch (e) {
        failed = e;
      }
      done++;
      if (label && (done % 250 === 0 || done === total)) {
        const el = (Date.now() - started) / 1000;
        const rate = done / el;
        const eta = Math.round((total - done) / Math.max(0.1, rate));
        process.stdout.write(`\r  ${label}: ${done}/${total} (${rate.toFixed(1)}/s, eta ${Math.floor(eta / 60)}m${eta % 60}s)   `);
      }
    }
  });
  await Promise.all(runners);
  if (label) process.stdout.write('\n');
  if (failed) throw failed;
}

/* ---------- extração da página ---------- */

/* prévias nunca entram */
const REJECT = /(_preview|preview[._/-]|_trailer|trailer[._/-]|blank\.mp4)/i;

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

function ldVideo(html) {
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    let json;
    try { json = JSON.parse(m[1]); } catch { continue; }
    const nodes = Array.isArray(json) ? json : (json['@graph'] || [json]);
    for (const node of nodes) {
      if (node && node['@type'] === 'VideoObject') return node;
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

/* URL de mídia: sem cache-buster e no host da CDN */
const mediaUrl = (u) => {
  if (!u) return null;
  let s = String(u).replace(/\\\//g, '/').split('#')[0].split('?')[0].trim();
  s = s.replace(/^https?:\/\/eromeporn\.com/i, CDN);
  return /^https?:\/\/.+\.mp4$/i.test(s) ? s : null;
};

/* candidatos a mp4 da página, do mais confiável ao mais solto */
function mp4Candidates(html, ld) {
  const out = [];
  const push = (u) => {
    const n = mediaUrl(u);
    if (!n || REJECT.test(n) || out.includes(n)) return;
    out.push(n);
  };

  if (ld?.contentUrl) push(ld.contentUrl);

  /* <source> do player principal (o feed lateral usa data-src em <video class="ts2-video--feed">) */
  for (const m of html.matchAll(/<source\b[^>]*>/gi)) {
    const src = /\bsrc=["']([^"']+)["']/i.exec(m[0])?.[1];
    if (src) push(src);
  }
  for (const m of html.matchAll(/<video\b[^>]*>/gi)) {
    if (/ts2-video--feed/i.test(m[0])) continue;
    const src = /\b(?:data-)?src=["']([^"']+)["']/i.exec(m[0])?.[1];
    if (src) push(src);
  }
  for (const m of html.matchAll(/https?:\/\/[^"'\s<>\\]+\.mp4[^"'\s<>\\]*/gi)) push(m[0]);
  return out;
}

/* variantes do MESMO vídeo (ex.: `x.mp4` × `x-HD.mp4`): fica o arquivo maior.
 * Os outros candidatos da página são vídeos do feed lateral — nunca entram. */
const stemOf = (u) => u.split('/').pop()
  .replace(/\.mp4$/i, '')
  .replace(/[-_](hd|sd|hq|lq|480p|720p|1080p)$/i, '')
  .toLowerCase();

async function choosePlay(cands) {
  if (!cands.length) return null;
  const base = stemOf(cands[0]);
  const same = cands.filter((u) => {
    const s = stemOf(u);
    return s === base || s.startsWith(`${base}-`) || s.startsWith(`${base}_`);
  });
  if (same.length <= 1) return cands[0];

  let best = cands[0];
  let bestSize = 0;
  for (const u of same.slice(0, 3)) {
    const r = await request(u, { ...HEAD, referer: `${SITE}/`, range: 'bytes=0-0' }, { gapMs: 400, tries: 2, as: 'bytes' });
    if (r.total > bestSize) { bestSize = r.total; best = u; }
  }
  return best;
}

export function extractPage(html) {
  const ld = ldVideo(html);
  const cands = mp4Candidates(html, ld);

  const rawDur = isoDur(ld?.duration)
    || isoDur(/itemprop=["']duration["'][^>]*content=["']([^"']+)["']/i.exec(html)?.[1])
    || null;

  const thumbRaw = Array.isArray(ld?.thumbnailUrl) ? ld.thumbnailUrl[0] : ld?.thumbnailUrl;
  const thumb = decode(thumbRaw || metaContent(html, /^(og:image|twitter:image)$/i) || '');
  const desc = stripTags(ld?.description || metaContent(html, /^(og:description|description)$/i) || '');

  return { cands, dur: rawDur, thumb: thumb || null, desc };
}

/* ---------- mapas de taxonomia (só quando o meta precisa ser montado do zero) ---------- */

async function loadMaps() {
  const cached = await readJSON(F_MAPS, null);
  if (cached?.categories) return cached;

  const out = { categories: {}, tags: {}, models: {}, at: new Date().toISOString() };
  const grab = async (p) => {
    const map = {};
    for (let page = 1; page <= 25; page++) {
      const r = await request(`${API}/${p}?per_page=100&page=${page}&_fields=id,name`, HEAD, { gapMs: 250 });
      if (!r.body) break;
      let arr;
      try { arr = JSON.parse(r.body); } catch { break; }
      if (!Array.isArray(arr) || !arr.length) break;
      for (const t of arr) map[t.id] = decode(t.name || '').trim();
      if (arr.length < 100) break;
    }
    return map;
  };

  out.categories = await grab('categories');
  const taxRaw = await request(`${API}/taxonomies`, HEAD, { gapMs: 250 });
  if (taxRaw.body) {
    try {
      const tax = JSON.parse(taxRaw.body);
      for (const [name, t] of Object.entries(tax || {})) {
        if (!/^(ts2_modelo|modelos?|models?|actors?|atrizes?)$/i.test(String(t.rest_base || name))) continue;
        out.models[t.rest_base || name] = await grab(t.rest_base || name);
      }
    } catch { /* segue sem modelos */ }
  }
  out.tags = await grab('tags');
  await writeJSON(F_MAPS, out);
  return out;
}

/* ---------- fases ---------- */

async function phaseMeta(pagesWanted) {
  const cached = await readJSON(F_META, []);
  const items = Array.isArray(cached) ? cached : [];
  const info = await readJSON(F_INFO, {});

  /* o meta.json antigo do wpgen já cobre o site inteiro */
  if (info.complete && items.length) {
    console.log(`  metadados em cache: ${items.length} posts (site informa ${info.total})`);
    return items;
  }

  const seen = new Set(items.map((it) => it.id));
  const done = new Set(info.pages || []);
  const maxPage = pagesWanted === Infinity ? 1000 : pagesWanted;
  const maps = await loadMaps();
  const media = await readJSON(F_MEDIA, {});

  const fields = ['id', 'date', 'link', 'title', 'excerpt', 'categories', 'tags', 'featured_media'].join(',');

  const absorb = (posts) => {
    for (const post of posts) {
      if (seen.has(post.id)) continue;
      seen.add(post.id);
      const genres = (post.categories || []).map((id) => maps.categories[id]).filter(Boolean);
      const tags = (post.tags || []).map((id) => maps.tags[id]).filter(Boolean);
      const models = Object.entries(maps.models).flatMap(([tax, map]) => (post[tax] || []).map((id) => map[id])).filter(Boolean);
      const m = post.featured_media ? media[post.featured_media] : null;
      items.push({
        id: String(post.id),
        title: stripTags(post.title?.rendered || ''),
        desc: stripTags(post.excerpt?.rendered || ''),
        date: post.date || null,
        link: post.link,
        mid: post.featured_media || null,
        thumbUrl: m?.u?.[0] || m?.s || null,
        thumbUrls: m?.u || [],
        genres: [...new Set(genres)].slice(0, 5),
        models: [...new Set(models)].slice(0, 6),
        tags: [...new Set(tags)].slice(0, 8),
      });
    }
  };

  let totalPages = 1;
  const pageUrl = (p) => `${API}/posts?per_page=${PER_PAGE}&page=${p}&_fields=${encodeURIComponent(fields)}&orderby=date&order=desc`;

  const first = await request(pageUrl(1), HEAD, { gapMs: 400 });
  if (!first.body) throw new Error('listagem não abriu');
  const firstPosts = JSON.parse(first.body);
  absorb(firstPosts);
  done.add(1);

  const siteTotal = Number(first.headers?.get('x-wp-total')) || null;
  if (siteTotal) info.total = siteTotal;
  totalPages = Number(first.headers?.get('x-wp-totalpages'))
    || Number(info.totalPages)
    || Math.ceil((info.total || items.length) / PER_PAGE);

  const last = Math.min(totalPages, maxPage);
  const rest = Array.from({ length: Math.max(0, last - 1) }, (_, i) => i + 2).filter((p) => !done.has(p));
  console.log(`  páginas: ${last}${done.size > 1 ? ` · ${done.size - 1} em cache` : ''}`);

  let sinceSave = 0;
  await runPool(rest, 4, async (p) => {
    const r = await request(pageUrl(p), HEAD, { gapMs: 260 });
    if (!r.body) return;
    let posts;
    try { posts = JSON.parse(r.body); } catch { return; }
    if (!Array.isArray(posts)) return;
    absorb(posts);
    done.add(p);
    process.stdout.write(`\r  metadados: ${items.length} posts · página ${done.size}/${last}   `);
    if (++sinceSave >= 8) {
      info.pages = [...done];
      await writeJSON(F_META, items);
      await writeJSON(F_INFO, info);
      sinceSave = 0;
    }
  }, null);
  process.stdout.write('\n');

  /* capas: uma requisição de /media a cada 100 posts */
  const mids = [...new Set(items.map((it) => it.mid).filter(Boolean))];
  for (let i = 0; i < mids.length; i += 100) {
    const chunk = mids.slice(i, i + 100);
    const need = chunk.filter((id) => media[id] === undefined);
    if (!need.length) continue;
    const r = await request(`${API}/media?include=${need.join(',')}&per_page=100&_fields=id,source_url,media_details`, HEAD, { gapMs: 220 });
    if (!r.body) continue;
    for (const m of JSON.parse(r.body)) {
      const sizes = m.media_details?.sizes || {};
      const pick = ['medium', 'thumbnail', 'post-thumbnail', 'large'].map((k) => sizes[k]?.source_url).filter(Boolean);
      media[m.id] = { u: [...new Set(pick)], s: m.source_url || null };
    }
    for (const id of need) if (media[id] === undefined) media[id] = null;
  }
  for (const it of items) {
    if (it.thumbUrl || !it.mid) continue;
    const m = media[it.mid];
    if (!m) continue;
    it.thumbUrls = m.u;
    it.thumbUrl = m.u[0] || m.s || null;
  }
  await writeJSON(F_MEDIA, media);

  if (done.size >= totalPages) info.complete = true;
  info.pages = [...done];
  info.totalPages = totalPages;
  await writeJSON(F_META, items);
  await writeJSON(F_INFO, info);
  return items;
}

/* mp4 que a REST às vezes entrega pronto (fallback quando a página falhar) */
async function phasePlaysRest(meta) {
  const plays = await readJSON(F_PLAYS, {});
  const info = await readJSON(F_INFO, {});
  if (info.playsScanned) {
    console.log(`  plays via REST em cache: ${Object.keys(plays).length}`);
    return plays;
  }

  const total = Math.ceil(meta.length / PER_PAGE);
  const done = new Set(info.playsPages || []);
  let scanned = done.size;
  const todo = Array.from({ length: total }, (_, i) => i + 1).filter((p) => !done.has(p));
  if (done.size) console.log(`  plays REST: ${done.size}/${total} páginas em cache`);

  await runPool(todo, 4, async (p) => {
    const r = await request(`${API}/posts?per_page=${PER_PAGE}&page=${p}&_fields=id,content`, HEAD, { gapMs: 230 });
    if (!r.body) return;
    let posts;
    try { posts = JSON.parse(r.body); } catch { return; }
    if (!Array.isArray(posts)) return;
    for (const post of posts) {
      const html = post.content?.rendered || '';
      const cand = mp4Candidates(html, null);
      if (cand.length) plays[post.id] = cand[0];
    }
    done.add(p);
    scanned++;
    process.stdout.write(`\r  plays REST: página ${scanned}/${total} · ${Object.keys(plays).length} com mp4   `);
    if (scanned % 20 === 0) {
      info.playsPages = [...done];
      await writeJSON(F_PLAYS, plays);
      await writeJSON(F_INFO, info);
    }
  }, null);
  process.stdout.write('\n');
  await writeJSON(F_PLAYS, plays);
  if (done.size >= total) info.playsScanned = true;
  info.playsPages = [...done];
  await writeJSON(F_INFO, info);
  console.log(`  plays via REST: ${Object.keys(plays).length}`);
  return plays;
}

async function phaseDetail(items, playsRest) {
  const cache = await readJSON(F_DETAIL, {});
  /* quem não tem play pela REST depende da página: vai na frente */
  const pending = items.filter((it) => cache[it.id] === undefined)
    .sort((a, b) => Number(!!playsRest[a.id]) - Number(!!playsRest[b.id]));
  if (!pending.length) {
    console.log(`  detalhes em cache: ${Object.keys(cache).length}`);
    return cache;
  }
  console.log(`  detalhes faltando: ${pending.length}`);

  let sinceSave = 0;
  let failed = 0;
  let semVideo = 0;

  /* o WAF bloqueia em episódios: pausa e volta, em vez de abortar a fase */
  let gate = 0;
  let consec403 = 0;
  let cooldowns = 0;
  const COOLDOWN_MS = 30000;
  const MAX_COOLDOWNS = Number(process.env.EROME_COOLDOWNS) || 8;
  const minutes = Number(process.env.EROME_DETAIL_MIN) || 0;
  const deadline = minutes > 0 ? Date.now() + minutes * 60000 : 0;
  const waitGate = async () => { const d = gate - Date.now(); if (d > 0) await sleep(d); };

  const save = async () => { await writeJSON(F_DETAIL, cache); sinceSave = 0; };

  try {
    await runPool(pending, 4, async (it) => {
      if (deadline && Date.now() > deadline) throw new Blocked('prazo dos detalhes esgotado (cache salvo)');
      await waitGate();
      const r = await request(it.link, { ...HEAD, referer: `${SITE}/` }, { gapMs: 250, soft403: true });
      if (r.status === 403) {
        failed++;
        if (++consec403 >= 8) {
          consec403 = 0;
          if (++cooldowns > MAX_COOLDOWNS) throw new Blocked(`${SITE} está bloqueando (403) em série — retome depois`);
          gate = Date.now() + COOLDOWN_MS;
          console.log(`\n  WAF 403 em série — pausa ${COOLDOWN_MS / 1000}s (${cooldowns}/${MAX_COOLDOWNS})`);
        }
        return;
      }
      if (!r.body) {
        if (r.status === 404 || r.status === 410) cache[it.id] = { play: '', dur: null, thumb: '', desc: '', status: r.status };
        else failed++;
        return;
      }
      consec403 = 0;
      const ex = extractPage(r.body);
      const play = await choosePlay(ex.cands);
      if (!play) semVideo++;
      cache[it.id] = { play: play || '', dur: ex.dur ?? null, thumb: ex.thumb || '', desc: ex.desc || '' };
      if (++sinceSave >= 300) await save();
    }, 'detalhes');
  } finally {
    await save();
  }

  console.log(`  sem vídeo na página: ${semVideo}${failed ? ` · 403/falhas (retomam): ${failed}` : ''}`);
  return cache;
}

async function phaseThumbs(items, detail, playsRest) {
  const todo = [];
  for (const it of items) {
    const play = detail[it.id]?.play || playsRest[it.id];
    if (!play) continue;   /* não gasta banda com quem não entra */
    try { await fs.access(path.join(THUMB_DIR, `${it.id}.jpg`)); } catch { todo.push(it); }
  }
  console.log(`  thumbs faltando: ${todo.length}`);
  if (!todo.length) return;

  let big = 0;
  /* o WAF bloqueia em episódios: pausa e volta (igual à fase de detalhes) */
  let gate = 0;
  let consec403 = 0;
  let cooldowns = 0;
  const MAX_COOLDOWNS = Number(process.env.EROME_COOLDOWNS) || 10;
  try {
    await runPool(todo, 3, async (it) => {
      const d = gate - Date.now();
      if (d > 0) await sleep(d);

      const candidates = [...new Set([it.thumbUrl, ...(it.thumbUrls || []), detail[it.id]?.thumb].filter(Boolean))].slice(0, 3);
      let best = null;
      for (const url of candidates) {
        const r = await request(url, { ...HEAD, referer: `${SITE}/`, accept: 'image/*,*/*' }, { gapMs: 400, tries: 3, as: 'bytes', soft403: true });
        if (r.status === 403) {
          if (++consec403 >= 8) {
            consec403 = 0;
            if (++cooldowns > MAX_COOLDOWNS) throw new Blocked(`${SITE} está bloqueando (403) as capas — retome depois`);
            gate = Date.now() + 30000;
            console.log(`\n  WAF 403 nas capas — pausa 30s (${cooldowns}/${MAX_COOLDOWNS})`);
          }
          continue;
        }
        consec403 = 0;
        if (!r.body || r.body.length < 500) continue;
        if (!best || r.body.length < best.length) best = r.body;
        if (r.body.length <= MAX_THUMB_BYTES) break;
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
    const okStatus = r.status === 200 || r.status === 206;
    const okType = /^(video\/|application\/(vnd\.apple\.mpegurl|x-mpegurl|octet-stream)|binary\/)/i.test(ct) || ct === '';
    const len = Number(r.headers.get('content-length')) || 0;
    if (r.body) { try { await r.arrayBuffer(); } catch {} }
    return { s: r.status, ct, ok: okStatus && okType && len > 0 };
  } catch (e) {
    return { s: 0, ct: '', ok: false, err: e.message };
  } finally {
    clearTimeout(to);
  }
}

async function phaseProbe(detail, playsRest) {
  const cache = await readJSON(F_PROBE, {});
  const urls = [...new Set([...Object.values(detail).map((d) => d.play), ...Object.values(playsRest)].filter(Boolean))];
  const pending = urls.filter((u) => cache[u] === undefined);
  if (!pending.length) {
    console.log(`  probe em cache: ${urls.length}`);
    return cache;
  }
  console.log(`  probe faltando: ${pending.length}`);

  let sinceSave = 0;
  let retry = 0;
  const save = async () => { await writeJSON(F_PROBE, cache); sinceSave = 0; };

  try {
    await runPool(pending, 12, async (url) => {
      await paced(new URL(url).host, 90);
      let r = await probeOnce(url, PROBE_HEAD);
      /* 403 aqui pode ser o WAF piscando: uma segunda chance antes de condenar */
      if (!r.ok && r.s === 403) {
        await sleep(1500);
        r = await probeOnce(url, PROBE_HEAD);
      }
      if (!r.s) { retry++; return; }       /* rede: não cacheia, tenta na próxima */
      cache[url] = r;
      if (++sinceSave >= 400) await save();
    }, 'probe');
  } finally {
    await save();
  }
  if (retry) console.log(`  probe sem resposta (retenta): ${retry}`);
  return cache;
}

async function build() {
  const meta = await readJSON(F_META, []);
  const detail = await readJSON(F_DETAIL, {});
  const playsRest = await readJSON(F_PLAYS, {});
  const probe = await readJSON(F_PROBE, {});
  const info = await readJSON(F_INFO, {});

  const items = [];
  const skipped = { semPlay: 0, playBloqueado: 0, semThumb: 0, semTitulo: 0, duracaoInvalida: 0 };
  const hostsBloqueados = {};

  for (const it of meta) {
    const title = cleanText(it.title);
    if (!titleOK(title)) { skipped.semTitulo++; continue; }

    const play = mediaUrl(detail[it.id]?.play || playsRest[it.id] || '');
    if (!play) { skipped.semPlay++; continue; }

    const p = probe[play];
    if (!p?.ok) {
      skipped.playBloqueado++;
      try { const h = new URL(play).host; hostsBloqueados[h] = (hostsBloqueados[h] || 0) + 1; } catch {}
      continue;
    }

    try { await fs.access(path.join(THUMB_DIR, `${it.id}.jpg`)); } catch { skipped.semThumb++; continue; }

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
  return saveCatalog(key, uniq, {
    label,
    site: SITE,
    totalSite: info.total || meta.length,
    postsLidos: meta.length,
    skipped,
    duplicates,
    hostsBloqueados,
  });
}

export async function run({ pages = 3, withDuration = true } = {}) {
  await fs.mkdir(DIR, { recursive: true });
  await fs.mkdir(THUMB_DIR, { recursive: true });

  const meta = await phaseMeta(pages);
  console.log(`  listados: ${meta.length}`);

  /* 1) mp4 que a REST entrega de graça (fallback se a página falhar) */
  let playsRest = {};
  try {
    playsRest = await phasePlaysRest(meta);
  } catch (e) {
    if (!(e instanceof Blocked)) throw e;
    console.log(`  ${e.message}`);
    playsRest = await readJSON(F_PLAYS, {});
  }

  /* 2) página do post: play + duração (a parte pesada) */
  let detail = {};
  try {
    detail = withDuration ? await phaseDetail(meta, playsRest) : await readJSON(F_DETAIL, {});
  } catch (e) {
    if (!(e instanceof Blocked)) throw e;
    console.log(`  ${e.message}`);
    detail = await readJSON(F_DETAIL, {});
  }
  const withPlay = meta.filter((it) => detail[it.id]?.play || playsRest[it.id]).length;
  console.log(`  com play: ${withPlay}/${meta.length}`);

  /* 3) capas */
  await phaseThumbs(meta, detail, playsRest);

  /* 4) o play toca no contexto do app? */
  let probe = {};
  try {
    probe = await phaseProbe(detail, playsRest);
  } catch (e) {
    if (!(e instanceof Blocked)) throw e;
    console.log(`  ${e.message}`);
    probe = await readJSON(F_PROBE, {});
  }

  return build();
}
