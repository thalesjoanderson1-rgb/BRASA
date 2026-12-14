/* utilidades compartilhadas pelos scrapers */

import fs from 'node:fs/promises';
import path from 'node:path';
import dns from 'node:dns';
import { fileURLToPath } from 'node:url';

/* alguns sites bloqueiam o IPv6 deste IP (WAF "Reputation: IP-dyn"); IPv4 passa */
dns.setDefaultResultOrder('ipv4first');

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA = path.join(ROOT, 'data');
export const THUMBS = path.join(ROOT, 'assets', 'thumbs');
export const CACHE = path.join(ROOT, '.cache');

export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', ndash: '–', mdash: '—' };

export const decode = (s = '') => s
  .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
  .replace(/&([a-z]+);/gi, (m, e) => ENTITIES[e.toLowerCase()] ?? m);

export const stripTags = (html = '') => decode(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

/* limpa propaganda: links, e-mails, @handles e CTAs */
export function cleanText(text = '') {
  return String(text)
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\bwww\.\S+/gi, ' ')
    .replace(/[\w.+-]+@[\w-]+\.[a-z]{2,}/gi, ' ')
    .replace(/(^|\s)@[a-z0-9_.]{2,}/gi, ' ')
    .replace(/\b(clique aqui|clica aqui|acesse|site oficial|link na bio|chama no zap|no telegram|telegram)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const MAX_DURATION = 4 * 60 * 60;
export const MAX_THUMB_BYTES = 200 * 1024;

/* duração plausível: inteiro positivo, no máximo 4h */
export function saneDuration(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n > MAX_DURATION) return null;
  return Math.round(n);
}

/* título precisa sobrar algo depois da limpeza de propaganda */
export const titleOK = (t) => String(t || '').replace(/\s+/g, ' ').trim().length >= 3;

/* remove ids repetidos mantendo a primeira ocorrência */
export function dedupe(items) {
  const seen = new Set();
  const out = [];
  let duplicates = 0;
  for (const it of items) {
    if (seen.has(it.id)) { duplicates++; continue; }
    seen.add(it.id);
    out.push(it);
  }
  return { items: out, duplicates };
}

export const readJSON = async (file, fallback) => {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return fallback; }
};

export const writeJSON = (file, data) => fs.writeFile(file, JSON.stringify(data));

export async function ensureDirs() {
  await fs.mkdir(DATA, { recursive: true });
  await fs.mkdir(THUMBS, { recursive: true });
  await fs.mkdir(CACHE, { recursive: true });
}

export async function get(url, headers = {}, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try {
      const ctrl = new AbortController();
      const to = setTimeout(() => ctrl.abort(), 25000);
      const r = await fetch(url, { headers, signal: ctrl.signal, redirect: 'follow' });
      clearTimeout(to);
      if (r.status === 429 || r.status === 503) { await sleep(1200 * (i + 1)); continue; }
      if (!r.ok) return null;
      return r;
    } catch {
      await sleep(500 * (i + 1));
    }
  }
  return null;
}

export const getText = async (url, headers) => {
  const r = await get(url, headers);
  return r ? r.text() : null;
};

export async function pool(items, limit, worker, label) {
  let cursor = 0, done = 0;
  const total = items.length;
  const started = Date.now();
  const runners = Array.from({ length: Math.min(limit, total) }, async () => {
    while (cursor < total) {
      const i = cursor++;
      try { await worker(items[i], i); } catch { /* segue */ }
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
}

export function categoriesOf(items) {
  const byCat = {};
  for (const it of items) for (const g of it.genres || []) byCat[g] = (byCat[g] || 0) + 1;
  return Object.entries(byCat)
    .sort((a, b) => b[1] - a[1])
    .map(([name, n]) => ({ name, n }));
}

export async function saveCatalog(source, items, extra = {}) {
  const catalog = {
    generated: new Date().toISOString(),
    source,
    count: items.length,
    ...extra,
    categories: categoriesOf(items),
    items,
  };
  await fs.writeFile(path.join(DATA, `${source}.json`), JSON.stringify(catalog));
  const mb = (Buffer.byteLength(JSON.stringify(catalog)) / 1048576).toFixed(1);
  console.log(`✓ data/${source}.json — ${items.length} vídeos · ${mb} MB · ${catalog.categories.length} gêneros`);
  return catalog;
}
