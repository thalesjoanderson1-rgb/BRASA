/**
 * fonte: buceteiro.com - WordPress com Cloudflare na frente
 *
 * Dois bloqueios, dois caminhos:
 *   1) `/wp-json/` -> challenge do Cloudflare. O mesmo REST responde em
 *      `/?rest_route=/wp/v2/...` (200).
 *   2) o host passou a devolver "Pagina indisponivel (403)" para o TLS do
 *      `fetch` depois de algumas centenas de paginas: HTML/JSON vao de
 *      `curl.exe` (mesmo UA + referer), que continua levando 200.
 *
 *   listagem  -> /?rest_route=/wp/v2/videos/{page}  (15 cards por pagina, 1042 paginas)
 *   taxonomia -> /?rest_route=/wp/v2/{categories,tags,model}
 *   detalhe   -> pagina do post: JSON-LD (titulo/descricao/duracao/capa) + iframe playernc
 *   play      -> playernc.com/player/video.php?uuid=... (301) -> premium.playernc.com/MMAAAA/{uuid}.mp4
 *
 * Fases retomaveis em `.cache/buceteiro/`:
 *   list -> tax -> detail -> streams -> thumbs -> build
 *
 *   node scraper/sources/buceteiro.mjs --all
 *   node scraper/sources/buceteiro.mjs --pages 20
 *   node scraper/sources/buceteiro.mjs --build
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import {
  UA, CACHE, THUMBS, readJSON, writeJSON,
  decode, stripTags, sleep, saveCatalog, cleanText,
  saneDuration, titleOK, dedupe, MAX_THUMB_BYTES,
} from '../lib.mjs';

const SITE = 'https://buceteiro.com';
/* /wp-json/ leva challenge do Cloudflare; ?rest_route= passa */
const REST = `${SITE}/?rest_route=/wp/v2`;
const PER_PAGE = 15;
const CURL = process.env.CURL_BIN || 'curl.exe';

export const key = 'buceteiro';
export const label = 'Buceteiro';

const HEAD = {
  'user-agent': UA,
  referer: `${SITE}/`,
  accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
  'accept-language': 'pt-BR,pt;q=0.9,en;q=0.8',
};
/* premium.playernc.com so responde com referer do player (hotlink) */
const MEDIA_HEAD = { 'user-agent': UA, referer: 'https://playernc.com/', accept: '*/*' };

const DIR = path.join(CACHE, key);
const F_LIST = path.join(DIR, 'list.json');
const F_TAX = path.join(DIR, 'tax.json');
const F_TAXMETA = path.join(DIR, 'taxmeta.json');
const F_DETAIL = path.join(DIR, 'detail.json');
const F_STREAM = path.join(DIR, 'streams.json');
const F_INFO = path.join(DIR, 'info.json');
const THUMB_DIR = path.join(THUMBS, key);
const JAR = path.join(DIR, 'jar.txt');
let hasJar = false;

/* ---------- rede: ritmo por host + portao global ---------- */

const pace = new Map();
const strikes = new Map();
const blockedHosts = new Set();
class Blocked extends Error {}

const envNum = (name, def) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : def;
};

const MAX_STRIKES = Math.max(1, envNum('BUCETEIRO_STRIKES', 12));
const GAP = envNum('BUCETEIRO_GAP', 180);
const WORKERS = Math.max(1, envNum('BUCETEIRO_WORKERS', 4));
const MEDIA_GAP = envNum('BUCETEIRO_MEDIA_GAP', 90);

/* quando o host responde o 403 de bloqueio, todos os workers esperam juntos */
const gate = { until: 0, level: 0 };

function penalize() {
  gate.level = Math.min(5, gate.level + 1);
  const wait = Math.min(120000, 15000 * 2 ** (gate.level - 1));
  gate.until = Math.max(gate.until, Date.now() + wait);
  return wait;
}

async function waitGate() {
  const ms = gate.until - Date.now();
  if (ms > 0) await sleep(Math.min(ms, 190000));
}

async function paced(host, gapMs) {
  await waitGate();
  const now = Date.now();
  const at = Math.max(now, pace.get(host) || 0);
  pace.set(host, at + gapMs);
  if (at > now) await sleep(at - now);
}

const drop = (r) => { try { r?.body?.cancel?.(); } catch { /* noop */ } };

/* fetch cru (playernc responde bem ao undici) */
async function fetchRaw(url, { headers = HEAD, gap = GAP, tries = 4, redirect = 'follow' } = {}) {
  const host = new URL(url).host;
  for (let i = 0; i < tries; i++) {
    await paced(host, gap);
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 30000);
    let r = null;
    try {
      r = await fetch(url, { headers, signal: ctrl.signal, redirect });
    } catch { /* rede/abort */ }
    finally { clearTimeout(to); }

    if (!r) { await sleep(800 * (i + 1)); continue; }
    if (r.status === 200 || r.status === 206 || r.status === 301 || r.status === 302
      || r.status === 307 || r.status === 308) {
      strikes.set(host, 0);
      if (gate.level > 0 && Date.now() >= gate.until) gate.level--;
      return r;
    }
    if (r.status === 404 || r.status === 410) return r;
    if (r.status !== 403 && r.status !== 429 && r.status !== 503 && r.status !== 520) return r;

    const n = (strikes.get(host) || 0) + 1;
    strikes.set(host, n);
    drop(r);
    const wait = penalize();
    if (n >= MAX_STRIKES) {
      throw new Blocked(`${host} bloqueou depois de ${n} tentativas (espera ${Math.round(wait / 1000)}s) - retome o mesmo comando`);
    }
  }
  return null;
}

/* ---------- curl.exe: HTML/JSON/capas de buceteiro.com ---------- */

function curlArgs(url, { referer = `${SITE}/`, accept = HEAD.accept, toFile = null } = {}) {
  const args = [
    '-sS', '-L', '--max-time', '40', '--compressed',
    '-A', UA,
    '-H', `accept: ${accept}`,
    '-H', 'accept-language: pt-BR,pt;q=0.9,en;q=0.8',
  ];
  /* cookie de sessao pego na home: o WAF trata melhor quem "navega" */
  if (hasJar) args.push('-b', JAR);
  if (referer) args.push('-e', referer);
  if (toFile) args.push('-o', toFile, '-w', '%{http_code} %{size_download}');
  else args.push('-w', '\n%{http_code}');
  args.push(url);
  return args;
}

function curlOnce(url, opts) {
  return new Promise((resolve) => {
    execFile(CURL, curlArgs(url, opts), { maxBuffer: 32 * 1024 * 1024, timeout: 60000 }, (err, stdout, stderr) => {
      if (err && !stdout) { resolve({ status: 0, text: null, size: 0, err: String(stderr || err.message) }); return; }
      const out = String(stdout);
      if (opts?.toFile) {
        const [code, size] = out.trim().split(/\s+/);
        resolve({ status: Number(code) || 0, text: null, size: Number(size) || 0 });
        return;
      }
      const cut = out.lastIndexOf('\n');
      const status = Number(out.slice(cut + 1).trim()) || 0;
      resolve({ status, text: status ? out.slice(0, cut) : null, size: 0 });
    });
  });
}

async function curlGet(url, { referer, accept, gap = GAP, tries = 6, toFile = null, soft = false } = {}) {
  const host = new URL(url).host;
  if (blockedHosts.has(host)) {
    if (soft) return { status: 403, text: null, size: 0 };
    blockedHosts.delete(host);
  }
  for (let i = 0; i < tries; i++) {
    await paced(host, gap);
    const r = await curlOnce(url, { referer, accept, toFile });
    if (r.status === 200 || r.status === 404 || r.status === 410) {
      strikes.set(host, 0);
      blockedHosts.delete(host);
      if (gate.level > 0 && Date.now() >= gate.until) gate.level--;
      return r;
    }
    if (!r.status) { await sleep(800 * (i + 1)); continue; }

    /* 403 = WAF do host: espera o cooldown global e tenta de novo */
    if (soft) { blockedHosts.add(host); return r; }

    const n = (strikes.get(host) || 0) + 1;
    strikes.set(host, n);
    const wait = penalize();
    if (n >= MAX_STRIKES) {
      throw new Blocked(`${host} bloqueou depois de ${n} tentativas (espera ${Math.round(wait / 1000)}s) - retome o mesmo comando`);
    }
  }
  return { status: 0, text: null, size: 0 };
}

async function primeJar() {
  try { await fs.access(JAR); hasJar = true; return; } catch { /* sem jar ainda */ }
  await new Promise((resolve) => {
    execFile(CURL, ['-sS', '-L', '--max-time', '40', '--compressed', '-A', UA, '-c', JAR, '-o', 'nul', `${SITE}/`], () => resolve());
  });
  try { await fs.access(JAR); hasJar = true; } catch { hasJar = false; }
}

const fetchPage = (url, referer) => curlGet(url, { referer: referer || `${SITE}/` });const fetchJson = async (url) => {
  const r = await curlGet(url, { accept: 'application/json,*/*' });
  if (!r.text) return { status: r.status, json: null, headers: new Headers() };
  try { return { status: 200, json: JSON.parse(r.text), headers: new Headers() }; }
  catch { return { status: r.status || 0, json: null, headers: new Headers() }; }
};

/* pool que propaga o bloqueio (o `pool` do lib engole o erro) */
async function runPool(items, limit, worker, lbl) {
  let cursor = 0;
  let done = 0;
  let fatal = null;
  const total = items.length;
  const t0 = Date.now();
  const runners = Array.from({ length: Math.min(limit, total) }, async () => {
    while (cursor < total && !fatal) {
      const i = cursor++;
      try { await worker(items[i], i); } catch (e) { if (e instanceof Blocked) fatal = e; }
      done++;
      if (lbl && (done % 200 === 0 || done === total)) {
        const el = (Date.now() - t0) / 1000;
        const rate = done / el;
        const eta = Math.round((total - done) / Math.max(0.1, rate));
        process.stdout.write(`\r  ${lbl}: ${done}/${total} (${rate.toFixed(1)}/s, eta ${Math.floor(eta / 60)}m${eta % 60}s)   `);
      }
    }
  });
  await Promise.all(runners);
  if (lbl) process.stdout.write('\n');
  if (fatal) throw fatal;
}

/* ---------- parsing ---------- */

const mmss = (txt) => {
  if (!txt) return null;
  const p = String(txt).trim().split(':').map(Number);
  if (p.some((n) => !Number.isFinite(n))) return null;
  if (p.length === 2) return p[0] * 60 + p[1];
  if (p.length === 3) return p[0] * 3600 + p[1] * 60 + p[2];
  return p.length === 1 ? p[0] : null;
};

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
    const prop = /(?:property|name)=["']([^"']+)["']/i.exec(m[0])?.[1];
    if (!prop || !want.test(prop)) continue;
    const content = /content=["']([^"']+)["']/i.exec(m[0])?.[1];
    if (content) return decode(content);
  }
  return null;
};

const UUID_RE = /playernc\.com\/player\/player\.php\?uuid=([0-9a-f-]{36})/i;
const BAD_GENRE = /^(sem categoria|uncategorized)$/i;

/* card do endpoint /wp/v2/videos: link + capa + duracao vem no `template` */
function parseCard(post) {
  const t = post.template || '';
  const link = /<a itemprop="URL" href="([^"]+)"/.exec(t)?.[1] || post.guid || null;
  const thumbUrl = /background-image:\s*url\(([^)]+)\)/.exec(t)?.[1] || null;
  const durText = /<span class="duration">[\s\S]*?<\/svg>\s*([\d:]+)\s*<\/span>/.exec(t)?.[1] || null;

  return {
    id: String(post.ID),
    title: stripTags(post.post_title || ''),
    link: link ? decode(link) : null,
    thumbUrl: thumbUrl ? decode(thumbUrl) : null,
    dur: mmss(durText),
    date: post.post_date ? String(post.post_date).replace(' ', 'T') : null,
  };
}

/* ---------- fases ---------- */

async function phaseList(pagesWanted) {
  const data = await readJSON(F_LIST, null);
  const state = data && Array.isArray(data.items) ? data : { max: 0, done: [], items: [] };
  const seen = new Set(state.items.map((it) => it.id));
  const done = new Set(state.done);

  const limit = pagesWanted === Infinity
    ? (state.max || 1042)
    : Math.min(pagesWanted, state.max || 1042);
  const start = state.done.length ? Math.max(...state.done) + 1 : 1;

  let sinceSave = 0;
  const save = async () => { await writeJSON(F_LIST, state); sinceSave = 0; };

  if (start > limit) {
    console.log(`  listagem em cache: ${state.items.length} cards, ${state.done.length} paginas`);
    return state.items;
  }

  for (let p = start; p <= limit; p++) {
    if (done.has(p)) continue;
    const r = await fetchJson(`${REST}/videos/${p}`);
    if (!r.json || !Array.isArray(r.json.posts) || !r.json.posts.length) {
      if (!r.json) console.log(`  pagina ${p} nao abriu (status ${r.status}) - retomo depois`);
      break;
    }
    state.max = Number(r.json.max_num_pages) || state.max;
    for (const post of r.json.posts) {
      const card = parseCard(post);
      if (!card.id || !card.link || seen.has(card.id)) continue;
      seen.add(card.id);
      state.items.push(card);
    }
    done.add(p);
    state.done = [...done];

    if (p % 25 === 0 || p === limit) {
      process.stdout.write(`\r  listagem: pagina ${p}/${state.max || limit} - ${state.items.length} cards   `);
      await save();
    } else if (++sinceSave >= 10) await save();

    if (state.max && p >= state.max) break;
    if (r.json.posts.length < PER_PAGE) break;
  }
  process.stdout.write('\n');
  await save();
  console.log(`  listagem: ${state.items.length} cards, ${state.done.length} paginas de ${state.max || '?'}`);
  return state.items;
}

async function grabMap(route, cap = 80) {
  const map = {};
  for (let p = 1; p <= cap; p++) {
    const r = await fetchJson(`${REST}/${route}&per_page=100&page=${p}&_fields=id,name,count`);
    if (!Array.isArray(r.json) || !r.json.length) break;
    for (const t of r.json) map[t.id] = decode(t.name || '').trim();
    if (r.json.length < 100) break;
  }
  return map;
}

async function phaseTax() {
  const cached = await readJSON(F_TAX, null);
  const cachedMeta = await readJSON(F_TAXMETA, null);
  if (cached?.categories && cachedMeta?.posts) {
    console.log(`  taxonomia em cache: ${Object.keys(cached.categories).length} categorias, ${Object.keys(cachedMeta.posts).length} posts`);
    return { tax: cached, meta: cachedMeta };
  }

  const tax = { categories: {}, tags: {}, models: {}, at: new Date().toISOString() };
  tax.categories = await grabMap('categories');
  tax.tags = await grabMap('tags');
  tax.models = await grabMap('model');
  await writeJSON(F_TAX, tax);
  console.log(`  taxonomia: ${Object.keys(tax.categories).length} categorias, ${Object.keys(tax.tags).length} tags, ${Object.keys(tax.models).length} modelos`);

  const posts = cachedMeta?.posts || {};
  const seen = new Set(Object.keys(posts));
  const info = await readJSON(F_INFO, {});
  const totalPages = Math.ceil((Number(info.total) || 15622) / 100);

  for (let p = 1; p <= totalPages; p++) {
    const r = await fetchJson(`${SITE}/?rest_route=/wp/v2/posts&per_page=100&page=${p}&_fields=id,categories,tags,model,actor`);
    if (!Array.isArray(r.json) || !r.json.length) break;
    for (const post of r.json) {
      const id = String(post.id);
      if (seen.has(id)) continue;
      seen.add(id);
      posts[id] = {
        g: (post.categories || []).map((i) => tax.categories[i]).filter(Boolean),
        t: (post.tags || []).map((i) => tax.tags[i]).filter(Boolean),
        m: (post.model || []).map((i) => tax.models[i]).filter(Boolean),
      };
    }
    if (p % 20 === 0) process.stdout.write(`\r  taxonomia dos posts: ${p}/${totalPages}   `);
  }
  process.stdout.write('\n');

  await writeJSON(F_TAXMETA, { posts });
  await writeJSON(F_INFO, info);
  return { tax, meta: { posts } };
}

async function phaseDetail(items) {
  const cache = await readJSON(F_DETAIL, {});
  const pending = items.filter((it) => cache[it.id] === undefined);
  if (!pending.length) {
    console.log(`  detalhes em cache: ${Object.keys(cache).length}`);
    return cache;
  }
  console.log(`  detalhes faltando: ${pending.length}`);

  let sinceSave = 0;
  const save = async () => { await writeJSON(F_DETAIL, cache); sinceSave = 0; };

  try {
    await runPool(pending, WORKERS, async (it) => {
      const r = await fetchPage(it.link);
      if (!r.text) {
        if (r.status === 404 || r.status === 410) {
          cache[it.id] = { uuid: '', dur: null, desc: '', thumb: '', locked: true, page: r.status };
        }
        return; /* falha transitoria: tenta na proxima run */
      }
      const html = r.text;
      const uuid = UUID_RE.exec(html)?.[1] || '';
      const ld = ldVideo(html);
      const locked = !uuid && /locked-message|locked-promo/i.test(html);

      cache[it.id] = {
        uuid,
        dur: isoDur(ld?.duration) || null,
        desc: stripTags(ld?.description
          || metaContent(html, /^(og:description|description|twitter:description)$/i)
          || ''),
        thumb: decode((Array.isArray(ld?.thumbnailUrl) ? ld.thumbnailUrl[0] : ld?.thumbnailUrl)
          || metaContent(html, /^(og:image|twitter:image)$/i) || ''),
        date: ld?.uploadDate || null,
        locked,
      };
      if (++sinceSave >= 100) { await save(); sinceSave = 0; }
    }, 'detalhes');
  } finally {
    await save();
  }

  const withPlay = Object.values(cache).filter((d) => d.uuid).length;
  console.log(`  com player: ${withPlay}/${items.length}`);
  return cache;
}

async function phaseStreams(detail) {
  const cache = await readJSON(F_STREAM, {});
  /* '' = uuid checado e sem mp4 (nao re-requisita) */
  const uuids = [...new Set(Object.values(detail).map((d) => d.uuid).filter(Boolean))];
  const pending = uuids.filter((u) => cache[u] === undefined);
  if (!pending.length) {
    console.log(`  streams em cache: ${Object.values(cache).filter(Boolean).length}`);
    return cache;
  }
  console.log(`  streams faltando: ${pending.length}`);

  let sinceSave = 0;
  const save = async () => { await writeJSON(F_STREAM, cache); sinceSave = 0; };

  try {
    await runPool(pending, 10, async (uuid) => {
      const r = await fetchRaw(`https://playernc.com/player/video.php?uuid=${uuid}`, {
        headers: MEDIA_HEAD, redirect: 'manual', gap: MEDIA_GAP,
      });
      const loc = r?.headers.get('location') || '';
      const ct = String(r?.headers.get('content-type') || '');
      drop(r);
      if (/^https:\/\/premium\.playernc\.com\/\d{6}\/[0-9a-f-]{36}\.mp4$/i.test(loc)) {
        cache[uuid] = loc;                       /* 301 -> mp4 do CDN */
      } else if (r?.status === 200 && /^video\/mp4/i.test(ct)) {
        cache[uuid] = `https://playernc.com/player/video.php?uuid=${uuid}`; /* entrega o mp4 direto */
      } else {
        cache[uuid] = '';
      }
      if (++sinceSave >= 200) { await save(); sinceSave = 0; }
    }, 'streams');
  } finally {
    await save();
  }
  console.log(`  mp4 resolvidos: ${Object.values(cache).filter(Boolean).length}`);
  return cache;
}

async function phaseThumbs(items, detail, streams) {
  const todo = [];
  for (const it of items) {
    const uuid = detail[it.id]?.uuid;
    if (!uuid || !streams[uuid]) continue;
    if (!it.thumbUrl && !detail[it.id]?.thumb) continue;
    try { await fs.access(path.join(THUMB_DIR, `${it.id}.jpg`)); } catch { todo.push(it); }
  }
  console.log(`  thumbs faltando: ${todo.length}`);
  if (!todo.length) return;

  let big = 0;
  await runPool(todo, WORKERS, async (it) => {
    const uuid = detail[it.id]?.uuid;
    const candidates = [...new Set([
      it.thumbUrl,
      detail[it.id]?.thumb,
      uuid ? `https://playernc.com/storage.thumbs/${uuid}.jpg` : null,
      uuid ? `https://playernc.com/storage.thumbs/${uuid}.png` : null,
    ].filter(Boolean))].slice(0, 4);
    for (const url of candidates) {
      if (blockedHosts.has(new URL(url).host)) continue;
      const tmp = path.join(THUMB_DIR, `${it.id}.part`);
      const r = await curlGet(url, {
        accept: 'image/*,*/*',
        gap: Math.min(GAP, 140),
        toFile: tmp,
        soft: true,
        referer: url.includes('playernc.com') ? 'https://playernc.com/' : `${SITE}/`,
      });
      if (r.status === 200 && r.size >= 800) {
        if (r.size > MAX_THUMB_BYTES) big++;
        await fs.rename(tmp, path.join(THUMB_DIR, `${it.id}.jpg`));
        return;
      }
      try { await fs.unlink(tmp); } catch { /* sem arquivo */ }
    }
  }, 'thumbs');

  if (big) console.log(`  thumbs >200KB: ${big}`);
}

async function build() {
  const state = await readJSON(F_LIST, { items: [] });
  const detail = await readJSON(F_DETAIL, {});
  const streams = await readJSON(F_STREAM, {});
  const taxmeta = await readJSON(F_TAXMETA, { posts: {} });
  const info = await readJSON(F_INFO, {});

  const items = [];
  const skipped = { semPlay: 0, bloqueado: 0, semStream: 0, semThumb: 0, semTitulo: 0, duracaoInvalida: 0 };
  const hosts = {};

  for (const it of state.items || []) {
    const d = detail[it.id];
    if (!d || !d.uuid) { if (d?.locked) skipped.bloqueado++; else skipped.semPlay++; continue; }

    const play = streams[d.uuid];
    if (!play) { skipped.semStream++; continue; }

    const title = cleanText(it.title);
    if (!titleOK(title)) { skipped.semTitulo++; continue; }

    try { await fs.access(path.join(THUMB_DIR, `${it.id}.jpg`)); } catch { skipped.semThumb++; continue; }

    const rawDur = it.dur ?? d.dur ?? null;
    const duration = saneDuration(rawDur);
    if (rawDur && !duration) skipped.duracaoInvalida++;

    const tax = taxmeta.posts?.[it.id] || {};
    const genres = [...new Set((tax.g || [])
      .map((g) => String(g).trim())
      .filter((g) => g && !BAD_GENRE.test(g)))].slice(0, 5);
    const tags = [...new Set((tax.t || [])
      .filter((t) => t && t.toLowerCase() !== it.title.trim().toLowerCase()))].slice(0, 8);

    try { hosts[new URL(play).host] = (hosts[new URL(play).host] || 0) + 1; } catch { /* noop */ }

    items.push({
      id: `${key}-${it.id}`,
      source: key,
      title,
      desc: cleanText(d.desc || '').slice(0, 320),
      date: (d.date ? String(d.date).slice(0, 19) : it.date) || null,
      link: it.link,
      thumb: `assets/thumbs/${key}/${it.id}.jpg`,
      duration,
      genres: genres.length ? genres : ['Amador'],
      models: [...new Set((tax.m || []).slice(0, 6))],
      tags,
      primary: genres[0] || 'Amador',
      play,
    });
  }

  const { items: uniq, duplicates } = dedupe(items);
  return saveCatalog(key, uniq, {
    label,
    site: SITE,
    totalSite: info.total || null,
    listados: (state.items || []).length,
    paginasLidas: (state.done || []).length,
    skipped,
    duplicates,
    hosts,
    /* o CDN do player so entrega com referer do proprio player (hotlink Cloudflare) */
    playReferer: 'https://playernc.com/',
  });
}

export async function run({ pages = Infinity, withThumbs = true, only = null } = {}) {
  await fs.mkdir(DIR, { recursive: true });
  await fs.mkdir(THUMB_DIR, { recursive: true });
  const want = (name) => !only || only.includes(name);

  await primeJar();

  const items = want('list') ? await phaseList(pages) : await readJSON(F_LIST, { items: [] }).then((s) => s.items || []);
  console.log(`  cards: ${items.length}`);

  if (want('tax')) await phaseTax();

  const detail = want('detail') ? await phaseDetail(items) : await readJSON(F_DETAIL, {});
  const streams = want('streams') ? await phaseStreams(detail) : await readJSON(F_STREAM, {});
  if (withThumbs && want('thumbs')) await phaseThumbs(items, detail, streams);

  return build();
}

/* ---------- CLI ---------- */

const isMain = !!process.argv[1] && /buceteiro\.mjs$/i.test(process.argv[1]);

if (isMain) {
  const args = process.argv.slice(2);
  const val = (flag, def) => {
    const i = args.indexOf(flag);
    return i >= 0 ? (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true) : def;
  };
  const all = args.includes('--all');
  const pages = all ? Infinity : Number(val('--pages', Infinity));
  const withThumbs = !args.includes('--no-thumbs');
  const buildOnly = args.includes('--build');
  const only = val('--only', null);
  const phases = typeof only === 'string' ? only.split(',').map((s) => s.trim()).filter(Boolean) : null;

  (buildOnly ? build() : run({ pages, withThumbs, only: phases }))
    .then((c) => console.log(`\nfim: ${c.count} videos`))
    .catch((e) => {
      if (e instanceof Blocked) { console.error(`\n${e.message}`); process.exit(2); }
      console.error('\nfalhou:', e.message || e);
      process.exit(1);
    });
}
