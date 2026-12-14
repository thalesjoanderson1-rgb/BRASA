#!/usr/bin/env node
/**
 * NOVA — organiza o catálogo por nome.
 *
 * Lê data/xv.json, data/clube.json e data/hotperis.json (tolera ausência/erro),
 * normaliza modelos e categorias (Title Case, acentos preservados) e escreve
 * data/index.json com:
 *
 *   models     → A-Z  { name, key, count, sources:{xv,clube,hotperis}, sampleIds[] }
 *   categories → A-Z  { name, count, sources }
 *   letters    → { "A": 123, ... }  (itens por letra inicial do título)
 *   titles     → A-Z  { letter, count, items:[{id,title,source}] }
 *   stats      → vídeos, fontes, modelos, categorias, duração média
 *
 * Uso: node tools/organize.mjs
 * Zero dependências.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data');
const OUT = path.join(DATA, 'index.json');
const SOURCES = (() => {
  try {
    const man = JSON.parse(fs.readFileSync(path.join(DATA, 'sources.json'), 'utf8'));
    if (Array.isArray(man.sources) && man.sources.length) return man.sources.map((s) => s.key);
  } catch { /* manifesto ainda não existe */ }
  return ['xv', 'clube', 'hotperis'];
})();

/* ---------------- normalização ---------------- */

const collapse = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** Remove pontuação solta nas pontas, preservando apóstrofo/hífen internos. */
function cleanName(raw) {
  return collapse(raw)
    .replace(/^[\s\-–—,;:|/\\"'“”‘’()[\]]+/, '')
    .replace(/[\s\-–—,;:|/\\"'“”‘’()[\]]+$/, '');
}

/** Title Case com acentos preservados: "d'ávila" → "D'Ávila", "BRUNA" → "Bruna". */
function titleCase(raw) {
  return cleanName(raw).replace(/(^|\s)(\S+)/gu, (_m, sep, word) => {
    const hasLower = /\p{Ll}/u.test(word);
    const hasUpper = /\p{Lu}/u.test(word);
    let w = hasUpper && !hasLower ? word.toLocaleLowerCase('pt-BR') : word;
    w = w.replace(/(^|[\s\-_'’/([.])(\p{L})/gu, (_x, s, ch) => s + ch.toLocaleUpperCase('pt-BR'));
    return sep + w;
  });
}

/** Nome utilizável? (≥ 2 caracteres, tem letra, não é só número) */
function usableName(name) {
  if (!name || [...name].length < 2) return false;
  if (!/\p{L}/u.test(name)) return false;
  if (/^[\d\s.,:ºª°+\-–—/]+$/.test(name)) return false;
  return true;
}

const nameKey = (name) => name.toLocaleLowerCase('pt-BR');

/** Primeira letra significativa do título; "#" para números/símbolos. */
function firstLetter(title) {
  const s = collapse(title).replace(/^[^\p{L}\p{N}]+/u, '');
  const ch = s.match(/[\p{L}\p{N}]/u)?.[0] || '#';
  if (!/\p{L}/u.test(ch)) return '#';
  const base = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleUpperCase('en-US');
  return /^[A-Z]$/.test(base) ? base : '#';
}

const cmp = (a, b) =>
  a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' }) || a.name.localeCompare(b.name, 'pt-BR');

/* ---------------- leitura ---------------- */

function readCatalog(source) {
  const file = path.join(DATA, `${source}.json`);
  if (!fs.existsSync(file)) {
    console.warn(`   · ${source}.json ausente — ignorado`);
    return [];
  }
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const items = Array.isArray(raw?.items) ? raw.items : [];
    console.log(`   · ${source}.json — ${items.length} itens`);
    return items;
  } catch (err) {
    console.warn(`   · ${source}.json inválido (${err.message}) — ignorado`);
    return [];
  }
}

/* ---------------- índice ---------------- */

console.log('NOVA · organizando catálogo');
const items = [];
const seenIds = new Set();
const sourceCounts = { xv: 0, clube: 0, hotperis: 0 };

for (const src of SOURCES) {
  for (const item of readCatalog(src)) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '').trim();
    const title = collapse(item.title);
    if (!id || !title || seenIds.has(id)) continue;
    seenIds.add(id);
    items.push({
      ...item,
      id,
      title,
      source: SOURCES.includes(item.source) ? item.source : src,
    });
    sourceCounts[SOURCES.includes(item.source) ? item.source : src] += 1;
  }
}

/* modelos e categorias */
const models = new Map(); // key -> { variants, count, sources, samples }
const categories = new Map();

function bump(map, name, source, sample) {
  const key = nameKey(name);
  let rec = map.get(key);
  if (!rec) {
    rec = { variants: new Map(), count: 0, sources: { xv: 0, clube: 0, hotperis: 0 }, samples: [] };
    map.set(key, rec);
  }
  rec.count += 1;
  rec.sources[source] = (rec.sources[source] || 0) + 1;
  rec.variants.set(name, (rec.variants.get(name) || 0) + 1);
  if (sample) rec.samples.push(sample);
}

const durations = [];
const titleBuckets = new Map();
const letters = {};

for (const item of items) {
  const source = item.source;

  for (const raw of Array.isArray(item.models) ? item.models : []) {
    const name = titleCase(raw);
    if (!usableName(name)) continue;
    bump(models, name, source, { id: item.id, t: Date.parse(item.date) || 0 });
  }

  for (const raw of Array.isArray(item.genres) ? item.genres : []) {
    const name = titleCase(raw);
    if (!usableName(name)) continue;
    bump(categories, name, source, null);
  }

  const dur = Number(item.duration);
  if (Number.isFinite(dur) && dur > 0) durations.push(dur);

  const letter = firstLetter(item.title);
  if (!titleBuckets.has(letter)) titleBuckets.set(letter, []);
  titleBuckets.get(letter).push({ id: item.id, title: item.title, source });
  letters[letter] = (letters[letter] || 0) + 1;
}

/* resolve o nome exibido: variante mais comum, depois a mais "capitalizada" */
function bestName(rec, key) {
  return [...rec.variants.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0], 'pt-BR'))[0]?.[0] || key;
}

const modelList = [...models.entries()]
  .map(([key, rec]) => {
    const name = bestName(rec, key);
    const sampleIds = [...rec.samples]
      .sort((a, b) => b.t - a.t)
      .map((s) => s.id)
      .filter((id, i, arr) => arr.indexOf(id) === i)
      .slice(0, 4);
    return { name, key, count: rec.count, sources: { ...rec.sources }, sampleIds };
  })
  .sort(cmp);

const categoryList = [...categories.entries()]
  .map(([key, rec]) => {
    const name = bestName(rec, key);
    return { name, key, count: rec.count, sources: { ...rec.sources } };
  })
  .sort(cmp);

/* títulos A-Z */
const order = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split(''), ...(titleBuckets.has('#') ? ['#'] : [])];
const titleIndex = order
  .filter((letter) => titleBuckets.has(letter))
  .map((letter) => {
    const group = titleBuckets
      .get(letter)
      .sort((a, b) => a.title.localeCompare(b.title, 'pt-BR', { sensitivity: 'base' }) || a.title.localeCompare(b.title, 'pt-BR'));
    return { letter, count: group.length, items: group };
  });

const lettersSorted = {};
for (const letter of order) if (letters[letter]) lettersSorted[letter] = letters[letter];

const avgDuration = durations.length
  ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
  : 0;

const stats = {
  videos: items.length,
  sources: { ...sourceCounts },
  sourceCount: SOURCES.filter((s) => sourceCounts[s] > 0).length,
  models: modelList.length,
  categories: categoryList.length,
  avgDuration,
};

/* sanidade */
const titleTotal = titleIndex.reduce((sum, g) => sum + g.items.length, 0);
const letterTotal = Object.values(lettersSorted).reduce((a, b) => a + b, 0);
if (titleTotal !== items.length || letterTotal !== items.length) {
  console.warn(`   ! contagem divergente: itens=${items.length} títulos=${titleTotal} letras=${letterTotal}`);
}

const index = {
  generated: new Date().toISOString(),
  sources: SOURCES,
  stats,
  letters: lettersSorted,
  models: modelList,
  categories: categoryList,
  titles: titleIndex,
};

fs.mkdirSync(DATA, { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(index));

const size = (fs.statSync(OUT).size / 1024).toFixed(0);
console.log(`\n   modelos:     ${stats.models}`);
console.log(`   categorias:  ${stats.categories}`);
console.log(`   vídeos:      ${stats.videos}`);
console.log(`   duração mé:  ${avgDuration}s`);
console.log(`\n→ data/index.json (${size} KB)`);
if (!items.length) console.warn('   ! nenhum catálogo encontrado — índice vazio gerado');
