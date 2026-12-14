/**
 * fonte: pornobengala.com — WordPress REST + CDN KVS (mp4 por id de vídeo)
 *
 * Por que não usar o wpgen: metade dos posts antigos não tem `<source>` na
 * página, e o wpgen só sabe ler a tag. Aqui o dado vem do `window.initials`
 * que o tema imprime em toda página:
 *   {"pageType":"video","videoData":{"id":<post>,"videoURL":"…/embed/<vid>",
 *    "thumbURL":"…/352x197/51.jpg","duration":"3:18"}}
 * Com o `<vid>` em mãos o arquivo é previsível no CDN:
 *   https://cdnv1.pornobengala.com/contents/videos/<bucket>/<vid>/<vid>_360p.mp4
 *   (bucket = floor(vid/1000)*1000)
 * Posts migrados guardam o arquivo com o **id do post** no lugar do id do
 * vídeo — por isso as duas formas entram como candidatas e quem decide é o
 * probe (200/206) no contexto do app.
 *
 * Fases (todas retomáveis em `.cache/pornobengala/`):
 *   meta   → posts da listagem REST (id, título, link, gêneros, mídia)
 *   media  → capas (media_details.sizes) em lote de 100
 *   detail → página do post: videoData (id do vídeo, duração, screenshot)
 *   play   → valida a URL do mp4 (play.json) e descarta 403/404
 *   thumbs → baixa `assets/thumbs/pornobengala/{id}.jpg`
 *   build  → `data/pornobengala.json`
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  UA, CACHE, THUMBS, pool, readJSON, writeJSON,
  stripTags, decode, sleep, saveCatalog, cleanText,
  saneDuration, titleOK, dedupe, MAX_THUMB_BYTES,
} from '../lib.mjs';

export const key = 'pornobengala';
export const label = 'Porno Bengala';

const SITE = 'https://www.pornobengala.com';
const API = `${SITE}/wp-json/wp/v2`;
const CDN = 'https://cdnv1.pornobengala.com';
const PER_PAGE = 100;

/* referer/origin que o app usa — é o que decide se um `play` toca de verdade */
const APP_ORIGIN = 'http://127.0.0.1:5179';

const WORKERS = 12;      /* páginas de detalhe */
const PROBE_WORKERS = 12;
const THUMB_WORKERS = 14;
const GAP = 90;          /* ms entre requisições do mesmo host */
const MEDIA_GAP = 80;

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
const F_DETAIL = path.join(DIR, 'detail.json');
const F_PROBE = path.join(DIR, 'probe.json');
const F_PLAY = path.join(DIR, 'play.json');
const THUMB_DIR = path.join(THUMBS, key);

/* ---------- rede: ritmo por host + disjuntor em 429/503 ---------- */

const pace = new Map();
const strikes = new Map();
class Blocked extends Error {}

async function paced(host, gapMs) {
  const now = Date.now();
  const at = Math.max(now, pace.get(host) || 0);
  pace.set(host, at + gapMs);
  if (at > now) await sleep(at - now);
}

async function request(url, headers, { gap = GAP, tries = 4 } = {}) {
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
      if (r.status === 200 || r.status === 206) {
        strikes.set(host, 0);
        return r;
      }
      if (r.status === 404 || r.status === 410) return r;
      if (r.status === 403 || r.status === 429 || r.status === 503) {
        const n = (strikes.get(host) || 0) + 1;
        strikes.set(host, n);
        const retryAfter = Number(r.headers.get('retry-after')) * 1000 || 0;
        await sleep(retryAfter || Math.min(45000, 2000 * n * (i + 1)));
        if (n >= 12) throw new Blocked(`${host} está limitando (${r.status}) — pare e tente mais tarde`);
        continue;
      }
      return r;
    }
    await sleep(600 * (i + 1));
  }
  return null;
}

async function fetchText(url, headers, opts) {
  const r = await request(url, headers, opts);
  if (!r) return { status: 0, text: null };
  const ok = r.status === 200 || r.status === 206;
  return { status: r.status, text: ok ? await r.text() : null };
}

async function fetchBuf(url, headers, opts) {
  const r = await request(url, headers, { tries: 3, ...opts });
  if (!r) return { status: 0, buf: null };
  if (r.status !== 200 && r.status !== 206) return { status: r.status, buf: null };
  return { status: r.status, buf: Buffer.from(await r.arrayBuffer()) };
}

/* ---------- leitura da página ---------- */

/* prévias nunca entram */
const REJECT = /(_trailer|trailer_|-trailer|preview\.|#0#|#1#|blank\.mp4|\.jpe?g|\.png|\.webp|\.vtt|\.gif)/i;
const usable = (u = '') => /^https?:\/\//i.test(u) && /\.mp4(\?|#|$)/i.test(u) && !REJECT.test(u);

/* o tema imprime todo o estado do player num JSON só */
function parseInitials(html) {
  const m = /window\.initials\s*=\s*(\{[\s\S]*?\});\s*<\/script>/.exec(html);
  if (!m) return null;
  try {
    const j = JSON.parse(m[1]);
    return j?.videoData && typeof j.videoData === 'object' ? j.videoData : null;
  } catch {
    return null;
  }
}

/* "3:18" / "1:02:33" → segundos */
function clockDuration(value) {
  const m = /^(\d+):(\d{1,2})(?::(\d{1,2}))?$/.exec(String(value || '').trim());
  if (!m) return null;
  const [, a, b, c] = m;
  return c ? +a * 3600 + +b * 60 + +c : +a * 60 + +b;
}

/* duration do JSON-LD, para quando o initials não traz */
function isoDuration(html) {
  const raw = /"duration"\s*:\s*"([^"]+)"/.exec(html)?.[1];
  if (!raw) return null;
  const m = /P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?/i.exec(raw);
  if (!m) return null;
  const total = (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0);
  return total > 0 ? Math.round(total) : null;
}

const embedIdOf = (url) => {
  const m = /\/(?:embed|video)[\/=](\d+)/i.exec(String(url || '')) || /(\d+)\s*$/.exec(String(url || ''));
  return m ? Number(m[1]) : null;
};

const cdnUrl = (id, quality = '_360p') => {
  const bucket = Math.floor(id / 1000) * 1000;
  return `${CDN}/contents/videos/${bucket}/${id}/${id}${quality}.mp4`;
};

/* candidatos em ordem de confiança: o que a página declara, depois o padrão do CDN */
function playCandidates(postId, videoData, html) {
  const out = [];
  for (const m of html.matchAll(/<source\b[^>]*\bsrc=["']([^"']+)["']/gi)) {
    try { out.push(new URL(decode(m[1]), SITE).href); } catch { /* ignora */ }
  }
  const embedId = embedIdOf(videoData?.videoURL);
  /* posts novos: arquivo no id interno do vídeo; migrados: no id do post */
  if (embedId) { out.push(cdnUrl(embedId)); out.push(cdnUrl(embedId, '_480p')); }
  out.push(cdnUrl(postId));
  out.push(cdnUrl(postId, '_480p'));
  return [...new Set(out.filter(usable))];
}

/* ---------- mapas de taxonomia / mídia ---------- */

async function phaseMaps() {
  const cached = await readJSON(F_MAPS, null);
  if (cached?.categories) return cached;

  const out = { categories: {}, tags: {}, at: new Date().toISOString() };
  const grab = async (pathName, cap) => {
    const map = {};
    for (let p = 1; p <= cap; p++) {
      const r = await fetchText(`${API}/${pathName}?per_page=100&page=${p}&_fields=id,name`, HEAD, { gap: 200 });
      if (!r.text) break;
      let arr;
      try { arr = JSON.parse(r.text); } catch { break; }
      if (!Array.isArray(arr) || !arr.length) break;
      for (const t of arr) map[t.id] = decode(t.name || '').trim();
      if (arr.length < 100) break;
    }
    return map;
  };

  out.categories = await grab('categories', 25);
  out.tags = await grab('tags', 20);
  await writeJSON(F_MAPS, out);
  console.log(`  taxonomias: ${Object.keys(out.categories).length} categorias · ${Object.keys(out.tags).length} tags`);
  return out;
}

const mediaCache = { data: null };
async function loadMedia() {
  if (!mediaCache.data) mediaCache.data = await readJSON(F_MEDIA, {});
  return mediaCache.data;
}

async function fetchMedia(ids) {
  const cache = await loadMedia();
  const missing = ids.filter((id) => cache[id] === undefined);
  for (let i = 0; i < missing.length; i += 100) {
    const chunk = missing.slice(i, i + 100);
    const r = await fetchText(
      `${API}/media?include=${chunk.join(',')}&per_page=100&_fields=id,source_url,media_details`,
      HEAD, { gap: 150 },
    );
    if (!r.text) continue;
    let arr;
    try { arr = JSON.parse(r.text); } catch { continue; }
    for (const m of arr) {
      const sizes = {};
      for (const [name, s] of Object.entries(m.media_details?.sizes || {})) {
        if (s?.source_url) sizes[name] = { url: s.source_url, w: s.width || 0, h: s.height || 0 };
      }
      cache[m.id] = { sizes, s: m.source_url || null };
    }
    for (const id of chunk) if (cache[id] === undefined) cache[id] = null;  /* id sem mídia */
    await writeJSON(F_MEDIA, cache);
  }
  return cache;
}

/* ---------- fases ---------- */

async function phaseMeta(pagesWanted) {
  const cached = await readJSON(F_META, []);
  /* ids sempre string: o REST devolve número e a comparação erraria */
  const items = Array.isArray(cached) ? dedupe(cached.map((it) => ({ ...it, id: String(it.id) }))).items : [];
  const info = await readJSON(F_INFO, {});
  if (info.complete) {
    console.log(`  metadados em cache: ${items.length} posts`);
    return items;
  }

  const maps = await phaseMaps();
  const seen = new Set(items.map((it) => it.id));
  const done = new Set(info.pages || []);

  const fields = 'id,date,link,title,excerpt,featured_media,categories,tags';
  const pageUrl = (p) => `${API}/posts?per_page=${PER_PAGE}&page=${p}&_fields=${encodeURIComponent(fields)}&orderby=date&order=desc`;

  const absorb = (posts) => {
    for (const post of posts) {
      const id = String(post.id);
      if (seen.has(id)) continue;
      seen.add(id);
      items.push({
        id,
        title: stripTags(post.title?.rendered || ''),
        desc: stripTags(post.excerpt?.rendered || ''),
        date: post.date || null,
        link: post.link,
        mid: post.featured_media || null,
        genres: [...new Set((post.categories || []).map((id) => maps.categories[id]).filter(Boolean))].slice(0, 5),
        tags: [...new Set((post.tags || []).map((id) => maps.tags[id]).filter(Boolean))].slice(0, 8),
        models: [],
        thumbUrl: null,
        thumbUrls: [],
        play: null,
        dur: null,
      });
    }
  };

  /* a primeira página define o total; as outras vão em paralelo */
  let first;
  try {
    first = await request(pageUrl(1), HEAD, { gap: 300 });
  } catch (e) {
    if (e instanceof Blocked) throw e;
    throw new Error('listagem não abriu');
  }
  if (!first) throw new Error('listagem não abriu');

  const total = Number(first.headers.get('x-wp-total')) || null;
  const totalPages = Number(first.headers.get('x-wp-totalpages')) || 1;
  if (total) info.total = total;
  absorb(await first.json());
  done.add(1);

  const last = Math.min(totalPages, pagesWanted === Infinity ? totalPages : pagesWanted);
  const rest = Array.from({ length: Math.max(0, last - 1) }, (_, i) => i + 2).filter((p) => !done.has(p));
  console.log(`  páginas: ${last} de ${totalPages}${done.size > 1 ? ` · ${done.size - 1} já em cache` : ''}`);

  let sinceSave = 0;
  try {
    await pool(rest, 4, async (p) => {
      const r = await request(pageUrl(p), HEAD);
      if (!r) return;
      let posts;
      try { posts = await r.json(); } catch { return; }
      if (!Array.isArray(posts)) return;
      absorb(posts);
      done.add(p);
      process.stdout.write(`\r  metadados: ${items.length} posts · página ${done.size}/${last}   `);
      if (++sinceSave >= 5) {
        info.pages = [...done];
        await writeJSON(F_META, items);
        await writeJSON(F_INFO, info);
        sinceSave = 0;
      }
    }, null);
  } finally {
    process.stdout.write('\n');
    info.pages = [...done];
    await writeJSON(F_META, items);
    await writeJSON(F_INFO, info);
  }

  if (done.size >= totalPages) {
    info.complete = true;
    await writeJSON(F_INFO, info);
  }
  return items;
}

async function phaseMediaMap(items) {
  const mids = [...new Set(items.map((it) => it.mid).filter(Boolean))];
  const cache = await loadMedia();
  const missing = mids.filter((id) => cache[id] === undefined);
  if (!missing.length) {
    console.log(`  capas: ${mids.length} em cache`);
    return cache;
  }
  console.log(`  capas a resolver: ${missing.length}`);
  const map = await fetchMedia(missing);
  for (const it of items) {
    const m = it.mid ? map[it.mid] : null;
    if (!m) continue;
    it.thumbUrls = Object.values(m.sizes).map((s) => s.url);
    it.thumbUrl = m.sizes.medium?.url || m.sizes.thumbnail?.url || m.s || null;
  }
  return map;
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
  let failed = 0;
  let semInitials = 0;
  const save = async () => { await writeJSON(F_DETAIL, cache); sinceSave = 0; };

  try {
    await pool(pending, WORKERS, async (it) => {
      const res = await fetchText(it.link, HEAD);
      const html = res.text;
      if (!html) {
        if (res.status === 404 || res.status === 410) {
          cache[it.id] = { play: '', dur: null, thumb: '', desc: '', alt: [] };  /* saiu do ar */
        } else failed++;
        return;
      }

      const vd = parseInitials(html);
      if (!vd) semInitials++;

      const dur = clockDuration(vd?.duration) || isoDuration(html);
      const thumb = decode(vd?.thumbURL || '');
      const alt = playCandidates(Number(it.id), vd, html);
      const desc = stripTags(vd?.description || '');

      cache[it.id] = {
        play: alt[0] || '',
        alt,
        dur: dur ?? null,
        thumb: thumb || '',
        desc: desc || '',
      };
      if (++sinceSave >= 400) await save();
    }, 'detalhes');
  } finally {
    await save();
  }

  if (failed) console.log(`  detalhes com falha transitória (tenta na próxima): ${failed}`);
  if (semInitials) console.log(`  páginas sem window.initials: ${semInitials}`);
  return cache;
}

/* ---------- probe: o play toca no contexto do app? ---------- */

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
    const okType = /^(video\/|application\/(vnd\.apple\.mpegurl|x-mpegurl)|application\/octet-stream|binary\/)/i.test(ct) || ct === '';
    if (r.body) { try { await r.arrayBuffer(); } catch { /* corpo curto */ } }
    return { s: r.status, ct, ok: okStatus && okType };
  } catch (e) {
    return { s: 0, ct: '', ok: false, err: e.message };
  } finally {
    clearTimeout(to);
  }
}

/* se falhar, repete com o referer do site: só pra saber se é hotlink */
async function probePlay(url) {
  const first = await probeOnce(url, PROBE_HEAD);
  if (first.ok) return { ...first, referer: false };
  const second = await probeOnce(url, { ...PROBE_HEAD, referer: `${SITE}/`, origin: SITE });
  if (second.ok) return { ...second, referer: true };
  await sleep(120);
  return { ...second, referer: false };
}

/**
 * Resolve o play de cada post: percorre os candidatos até um que responda
 * 200/206 no contexto do app. Resultado em `play.json`:
 *   { "<post>": { play: "https://…", s: 206, ct: "video/mp4" } }  ou { play: "" }
 */
async function phasePlay(items, detail) {
  const cache = await readJSON(F_PLAY, {});
  const probe = await readJSON(F_PROBE, {});
  const pending = items.filter((it) => cache[it.id] === undefined);
  if (!pending.length) {
    console.log(`  plays em cache: ${Object.keys(cache).length}`);
    return cache;
  }
  console.log(`  plays faltando: ${pending.length}`);

  let sinceSave = 0;
  const save = async () => {
    await writeJSON(F_PLAY, cache);
    await writeJSON(F_PROBE, probe);
    sinceSave = 0;
  };

  try {
    await pool(pending, PROBE_WORKERS, async (it) => {
      const d = detail[it.id];
      const list = [...new Set([...(d?.alt || []), d?.play].filter(usable))].slice(0, 5);
      if (!list.length) { cache[it.id] = { play: '', why: 'sem-fonte' }; return; }

      let lastStatus = 0;
      for (const url of list) {
        let p = probe[url];
        if (!p || (!p.s && p.ok === undefined)) {
          p = await probePlay(url);
          if (!p.s) return;              /* rede: tenta na próxima run, não cacheia */
          probe[url] = p;
        }
        lastStatus = p.s;
        if (p.ok && !p.referer) {
          cache[it.id] = { play: url, s: p.s, ct: p.ct };
          if (++sinceSave >= 400) await save();
          return;
        }
        if (p.referer) { cache[it.id] = { play: '', why: 'referer' }; return; }
      }
      cache[it.id] = {
        play: '',
        why: lastStatus === 403 ? 'bloqueado' : (lastStatus === 404 || lastStatus === 410 ? '404' : 'sem-resposta'),
      };
      if (++sinceSave >= 400) await save();
    }, 'plays');
  } finally {
    await save();
  }
  return cache;
}

/* ---------- capas ---------- */

const ratioOK = (s) => s && s.w >= 300 && s.h > 0 && s.w / s.h >= 1.3 && s.w / s.h <= 2.2;

async function phaseThumbs(items, detail, play, media) {
  const todo = [];
  for (const it of items) {
    if (!play[it.id]?.play) continue;
    try { await fs.access(path.join(THUMB_DIR, `${it.id}.jpg`)); } catch { todo.push(it); }
  }
  console.log(`  thumbs faltando: ${todo.length}`);

  let big = 0;
  try {
    await pool(todo, THUMB_WORKERS, async (it) => {
      const m = it.mid ? media[it.mid] : null;
      const candidates = [];
      /* medium do WordPress é 4-5x menor; fica de fora só quando o original é uma tira */
      if (ratioOK(m?.sizes?.medium)) candidates.push(m.sizes.medium.url);
      if (detail[it.id]?.thumb) candidates.push(detail[it.id].thumb);
      if (ratioOK(m?.sizes?.large)) candidates.push(m.sizes.large.url);
      if (ratioOK(m?.sizes?.thumbnail)) candidates.push(m.sizes.thumbnail.url);
      if (it.thumbUrl) candidates.push(it.thumbUrl);
      if (m?.s) candidates.push(m.s);
      const list = [...new Set(candidates.filter(Boolean))].slice(0, 4);

      let best = null;
      for (const url of list) {
        const res = await fetchBuf(url, { ...HEAD, accept: 'image/*' }, { gap: MEDIA_GAP });
        if (!res.buf || res.buf.length < 500) continue;
        if (!best || res.buf.length < best.length) best = res.buf;
        if (res.buf.length <= MAX_THUMB_BYTES) break;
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

/* ---------- build ---------- */

export async function build() {
  const meta = await readJSON(F_META, []);
  const detail = await readJSON(F_DETAIL, {});
  const play = await readJSON(F_PLAY, {});
  const info = await readJSON(F_INFO, {});

  const items = [];
  const skipped = { semPlay: 0, semThumb: 0, semTitulo: 0, duracaoInvalida: 0 };
  const motivos = {};
  const boil = /(18 anos|maiores de idade|conte[úu]do adulto|adultos? apenas|idade para acessar|you must be 18|adults only)/i;

  for (const it of meta) {
    const title = cleanText(it.title);
    if (!titleOK(title)) { skipped.semTitulo++; continue; }

    const p = play[it.id];
    if (!p?.play) {
      skipped.semPlay++;
      const why = p?.why || 'nao-verificado';
      motivos[why] = (motivos[why] || 0) + 1;
      continue;
    }

    try { await fs.access(path.join(THUMB_DIR, `${it.id}.jpg`)); } catch { skipped.semThumb++; continue; }

    const rawDur = detail[it.id]?.dur ?? it.dur ?? null;
    const duration = saneDuration(rawDur);
    if (rawDur && !duration) skipped.duracaoInvalida++;

    const genres = (it.genres || []).map((g) => String(g).trim()).filter(Boolean).slice(0, 5);
    const finalGenres = genres.length ? genres : ['Amador'];

    let desc = cleanText(it.desc || '');
    const descPage = cleanText(detail[it.id]?.desc || '');
    if (descPage && (desc.length < 60 || boil.test(desc))) desc = descPage;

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
      play: p.play,
    });
  }

  const { items: uniq, duplicates } = dedupe(items);
  return saveCatalog(key, uniq, {
    label,
    site: SITE,
    totalSite: info.total || meta.length,
    postsLidos: meta.length,
    skipped,
    motivos,
    duplicates,
  });
}

export async function run({ pages = 3 } = {}) {
  await fs.mkdir(DIR, { recursive: true });
  await fs.mkdir(THUMB_DIR, { recursive: true });

  const meta = await phaseMeta(pages);
  console.log(`  listados: ${meta.length}`);
  const media = await phaseMediaMap(meta);

  let detail = await readJSON(F_DETAIL, {});
  try {
    detail = await phaseDetail(meta);
  } catch (e) {
    if (!(e instanceof Blocked)) throw e;
    console.log(`  ${e.message}`);
    detail = await readJSON(F_DETAIL, {});
  }

  const comCandidato = meta.filter((it) => detail[it.id]?.alt?.length || it.play || detail[it.id]?.play).length;
  console.log(`  com candidato de play: ${comCandidato}/${meta.length}`);

  let play = {};
  try {
    play = await phasePlay(meta, detail);
  } catch (e) {
    if (!(e instanceof Blocked)) throw e;
    console.log(`  ${e.message}`);
    play = await readJSON(F_PLAY, {});
  }
  console.log(`  plays válidos: ${Object.values(play).filter((p) => p.play).length}`);

  await phaseThumbs(meta, detail, play, media);
  return build();
}
