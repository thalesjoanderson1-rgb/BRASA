/* fontes KVS (listagem paginada + mp4 com token resolvido na página do vídeo) */

import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import {
  UA, CACHE, THUMBS, get, getText, pool, readJSON, writeJSON,
  stripTags, cleanText, sleep, saveCatalog,
} from '../lib.mjs';

const SITES = {
  xvideosonly: {
    key: 'xvideosonly',
    label: 'Xvideos Only',
    site: 'https://xvideosonly.com',
    list: (n) => (n === 1 ? 'https://xvideosonly.com/latest-updates/' : `https://xvideosonly.com/latest-updates/${n}/`),
    ua: UA,
    curl: false,
  },
  tubepussy: {
    key: 'tubepussy',
    label: 'TubePussy',
    site: 'https://tubepussy.org',
    list: (n) => (n === 1 ? 'https://tubepussy.org/latest-updates/' : `https://tubepussy.org/latest-updates/${n}/`),
    ua: 'Mozilla/5.0 Chrome/126.0',
    curl: true,
  },
};

const HEAD = (cfg) => ({ 'user-agent': cfg.ua, referer: `${cfg.site}/`, accept: 'text/html,*/*' });

/* cloudflare bloqueia o TLS do undici; curl passa */
function curlText(url, referer, ua) {
  return new Promise((resolve) => {
    execFile('curl.exe', [
      '-sS', '-L', '--max-time', '25',
      '-A', ua, '-e', referer,
      '-H', 'Accept: text/html,application/xhtml+xml',
      '-H', 'Accept-Language: pt-BR,pt;q=0.9,en;q=0.8',
      url,
    ], { maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => resolve(err ? null : stdout));
  });
}

const videoUrlOf = (html) => {
  if (!html) return null;
  const flat = html.replace(/\\\//g, '/');
  const direct = /video_url\s*:\s*['"]([^'"]+\.mp4[^'"]*)['"]/.exec(flat)?.[1];
  if (direct) return direct;
  const alt = /video_alt_url\s*:\s*['"]([^'"]+\.mp4[^'"]*)['"]/.exec(flat)?.[1];
  if (alt) return alt;
  const any = [...flat.matchAll(/https:\/\/[^\s"'<>]+\.mp4\/\?v-acctoken=[^\s"'<>]+/g)].map((m) => m[0]);
  return any[0] || null;
};

function parseList(html, cfg) {
  const out = [];
  const blocks = html.split('<div class="item').slice(1);

  for (const raw of blocks) {
    const block = raw.slice(0, 2600);
    const link = /href="(https?:\/\/[^"]+\/)"/.exec(block)?.[1];
    if (!link) continue;

    const title = stripTags(
      /title="([^"]*)"/.exec(block)?.[1]
      || /<strong class="title">([\s\S]*?)<\/strong>/.exec(block)?.[1]
      || ''
    );
    if (!title) continue;

    const thumb = /data-original="([^"]+)"/.exec(block)?.[1]
      || /src="(https?:\/\/[^"]*videos_screenshots[^"]*)"/.exec(block)?.[1]
      || null;

    const dur = /class="[^"]*duration[^"]*"[^>]*>([\d:]+)</.exec(block)?.[1] || null;

    const id = String(link).replace(/\/$/, '').split('/').filter(Boolean).pop();
    out.push({ link, title, thumb, dur, id, cfgKey: cfg.key });
  }
  return out;
}

const mmss = (s) => {
  if (!s) return null;
  const p = s.split(':').map(Number);
  if (p.some(Number.isNaN)) return null;
  return p.length === 2 ? p[0] * 60 + p[1] : p[0] * 3600 + p[1] * 60 + p[2];
};

async function phaseList(cfg, maxPages) {
  const dir = path.join(CACHE, cfg.key);
  const file = path.join(dir, 'list.json');
  await fs.mkdir(dir, { recursive: true });

  const cached = await readJSON(file, []);
  if (cached.length > 50) {
    console.log(`  listagem em cache: ${cached.length}`);
    return cached;
  }

  const items = [];
  const seen = new Set();
  let emptyStreak = 0;

  for (let n = 1; n <= maxPages; n++) {
    const html = cfg.curl ? await curlText(cfg.list(n), cfg.site + '/', cfg.ua) : await getText(cfg.list(n), HEAD(cfg));
    if (!html) { emptyStreak++; if (emptyStreak >= 2) break; continue; }

    const found = parseList(html, cfg).filter((it) => {
      if (seen.has(it.link)) return false;
      seen.add(it.link);
      return true;
    });

    if (!found.length) { emptyStreak++; if (emptyStreak >= 2) break; continue; }
    emptyStreak = 0;
    items.push(...found);

    if (n % 25 === 0) {
      console.log(`  listagem: ${n} páginas · ${items.length} itens`);
      await writeJSON(file, items);
    }
    if (!cfg.curl) await sleep(60);
  }

  await writeJSON(file, items);
  return items;
}

async function phasePlay(cfg, items) {
  const dir = path.join(CACHE, cfg.key);
  const file = path.join(dir, 'plays.json');
  const cache = await readJSON(file, {});
  const pending = items.filter((it) => !cache[it.id]);

  console.log(`  plays faltando: ${pending.length}`);

  let sinceSave = 0;
  const save = async () => { await writeJSON(file, cache); sinceSave = 0; };

  await pool(pending, cfg.curl ? 6 : 12, async (it) => {
    const html = cfg.curl
      ? await curlText(it.link, cfg.site + '/', cfg.ua)
      : await getText(it.link, HEAD(cfg));

    const url = videoUrlOf(html);
    cache[it.id] = url || null;
    if (++sinceSave >= 300) await save();
  }, 'plays');

  await save();
  return cache;
}

async function phaseThumbs(cfg, items) {
  const dir = path.join(THUMBS, cfg.key);
  await fs.mkdir(dir, { recursive: true });

  const todo = [];
  for (const it of items) {
    if (!it.thumb) continue;
    try { await fs.access(path.join(dir, `${it.id}.jpg`)); } catch { todo.push(it); }
  }
  console.log(`  thumbs faltando: ${todo.length}`);

  await pool(todo, 14, async (it) => {
    const r = await get(it.thumb, HEAD(cfg));
    if (!r) return;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 500) return;
    await fs.writeFile(path.join(dir, `${it.id}.jpg`), buf);
  }, 'thumbs');
}

export async function runSite(name, { maxPages = 4000 } = {}) {
  const cfg = SITES[name];
  if (!cfg) throw new Error('site kvs desconhecido: ' + name);

  console.log(`  ${cfg.label}`);
  const items = await phaseList(cfg, maxPages);
  console.log(`  listados: ${items.length}`);

  await phaseThumbs(cfg, items);

  const out = [];
  let noThumb = 0, noPlay = 0;

  for (const it of items) {
    try { await fs.access(path.join(THUMBS, cfg.key, `${it.id}.jpg`)); } catch { noThumb++; continue; }
    const play = `/mp4?p=${encodeURIComponent(it.link)}`;

    out.push({
      id: `${cfg.key}-${it.id}`,
      source: cfg.key,
      title: cleanText(it.title),
      desc: '',
      date: null,
      link: it.link,
      thumb: `assets/thumbs/${cfg.key}/${it.id}.jpg`,
      duration: mmss(it.dur),
      genres: [],
      models: [],
      tags: [],
      primary: 'Amador',
      play,
    });
  }

  return saveCatalog(cfg.key, out, {
    label: cfg.label,
    site: cfg.site,
    skipped: { semThumb: noThumb, semPlay: noPlay },
  });
}

export async function run() {
  await runSite('xvideosonly');
  await runSite('tubepussy');
  return null;
}

export async function build() {
  for (const name of Object.keys(SITES)) await runSite(name).catch(() => {});
}
