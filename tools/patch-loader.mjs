/* substitui load() por carregamento progressivo via /feed */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(ROOT, 'js', 'app.js');
let src = fs.readFileSync(file, 'utf8');

const startMarker = '  async function load(force) {';
const endMarker = '\n  function clockWidget() {';

const a = src.indexOf(startMarker);
const b = src.indexOf(endMarker);
if (a < 0 || b < 0) { console.log('marcadores não encontrados', a, b); process.exit(1); }

const replacement = `  const CHUNK = 300;
  const CHUNK_BG = 900;

  function normalizeItem(raw, fallbackSource) {
    if (!raw || !raw.id || !raw.title) return null;
    const strArr = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()) : []);
    const genres = strArr(raw.genres);
    const it = {
      id: String(raw.id),
      source: String(raw.source || fallbackSource || 'local'),
      title: String(raw.title).trim(),
      desc: String(raw.desc || ''),
      date: raw.date || '',
      link: raw.link || '',
      thumb: raw.thumb || '',
      duration: Number(raw.duration) || 0,
      genres,
      models: strArr(raw.models),
      tags: strArr(raw.tags),
      primary: raw.primary || genres[0] || raw.source || '',
      play: raw.play || '',
      streamId: raw.streamId || '',
    };
    it._s = norm([it.title, it.desc, it.genres.join(' '), it.models.join(' '), it.tags.join(' ')].join(' '));
    return it;
  }

  function sortItems(items) {
    items.sort((a, b) => {
      if (!a.date && !b.date) return 0;
      if (!a.date) return 1;
      if (!b.date) return -1;
      return a.date < b.date ? 1 : -1;
    });
  }

  function rebuildIndexes(items, catMap) {
    const sourceCounts = {};
    const modelMap = new Map();

    for (const it of items) {
      sourceCounts[it.source] = (sourceCounts[it.source] || 0) + 1;
      for (const raw of it.models) {
        const name = niceName(raw);
        if (!name || name.length < 2 || /^\\d+$/.test(name)) continue;
        const k = norm(name);
        const entry = modelMap.get(k) || { name, count: 0 };
        entry.count++;
        modelMap.set(k, entry);
      }
    }

    state.sourceCounts = sourceCounts;
    state.models = [...modelMap.values()].sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
    if (catMap) {
      state.cats = [...catMap.entries()].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n);
    }
  }

  /* resto do catálogo chega em segundo plano, sem travar a home */
  async function loadRemaining(todo, seen, offsets) {
    let appended = 0;
    let lastRender = 0;

    for (const s of todo) {
      let offset = offsets.get(s.key) || 0;
      const total = Number(s.count) || Infinity;

      while (offset < total) {
        let pack;
        try {
          const r = await fetch(url(\`/feed?src=\${encodeURIComponent(s.key)}&offset=\${offset}&limit=\${CHUNK_BG}\`));
          if (!r.ok) break;
          pack = await r.json();
        } catch { break; }

        const chunk = pack.items || [];
        if (!chunk.length) break;

        for (const raw of chunk) {
          const it = normalizeItem(raw, s.key);
          if (!it || seen.has(it.id)) continue;
          seen.add(it.id);
          state.items.push(it);
          appended++;
        }

        offset += chunk.length;
        offsets.set(s.key, offset);

        const now = Date.now();
        if (now - lastRender > 1800 && !document.getElementById('p-error')) {
          lastRender = now;
          sortItems(state.items);
          rebuildIndexes(state.items, null);
          if (!document.querySelector('.sheet.on') && !document.querySelector('#player.on')) render();
        }
      }
    }

    if (appended) {
      sortItems(state.items);
      rebuildIndexes(state.items, null);
      if (!document.querySelector('.sheet.on') && !document.querySelector('#player.on')) render();
    }

    state.loadingCatalog = false;
    document.getElementById('cat-status')?.remove();
  }

  async function load(force) {
    const screen = $('#screen');
    const first = !state.items.length;
    if (first) {
      screen.innerHTML = skeletonHTML();
      screen.scrollTop = 0;
    } else if (force) {
      toast('Recarregando catálogo...');
    }

    try {
      const bust = force ? '?t=' + Date.now() : '';

      let list = null;
      try {
        const r = await fetch(url('data/sources.json') + bust);
        if (r.ok) {
          const j = await r.json();
          if (Array.isArray(j.sources) && j.sources.length) list = j.sources;
        }
      } catch { /* manifesto indisponível */ }

      if (!list) {
        list = [
          { key: 'xv', label: 'Xvideos', file: 'data/xv.json', count: 0 },
          { key: 'clube', label: 'Clube', file: 'data/clube.json', count: 0 },
          { key: 'hotperis', label: 'HotPeris', file: 'data/hotperis.json', count: 0 },
        ];
      }

      state.sources = Object.fromEntries(list.map((s) => [s.key, s.label || s.key]));

      const catMap = new Map();
      for (const s of list) {
        for (const c of s.categories || []) {
          if (!c || !c.name) continue;
          catMap.set(c.name, (catMap.get(c.name) || 0) + (Number(c.n) || 0));
        }
      }

      const seen = new Set();
      const items = [];
      const offsets = new Map();

      const firsts = await Promise.allSettled(
        list.map(async (s) => {
          const r = await fetch(url(\`/feed?src=\${encodeURIComponent(s.key)}&offset=0&limit=\${CHUNK}\`) + bust);
          if (!r.ok) return { key: s.key, items: [], total: 0 };
          const j = await r.json();
          return { key: s.key, items: j.items || [], total: Number(j.total) || 0 };
        })
      );

      for (const res of firsts) {
        if (res.status !== 'fulfilled') continue;
        const { key, items: chunk } = res.value;
        offsets.set(key, chunk.length);
        for (const raw of chunk) {
          const it = normalizeItem(raw, key);
          if (!it || seen.has(it.id)) continue;
          seen.add(it.id);
          items.push(it);
        }
      }

      if (!items.length) throw new Error('catálogo vazio');

      sortItems(items);
      state.items = items;
      rebuildIndexes(items, catMap);

      render();
      startHero();
      if (force) toast(\`\${fmtNum(items.length)} vídeos carregados\`);

      const rest = list.filter((s) => (offsets.get(s.key) || 0) < (Number(s.count) || 0));
      if (rest.length) {
        state.loadingCatalog = true;
        loadRemaining(rest, seen, offsets);
      }
    } catch (err) {
      if (state.items.length) {
        toast('Não deu pra recarregar o catálogo');
        render();
        return;
      }
      screen.innerHTML = \`
        <div class="empty" style="padding-top:90px">
          <div class="empty-ic">
            <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path fill="currentColor" d="M12 3 1.5 21h21L12 3zm0 5.2 6.6 11.3H5.4L12 8.2M11 11v4h2v-4h-2zm0 5v2h2v-2h-2z"/></svg>
          </div>
          <b>Catálogo não carregou</b>
          <p>Confere se o servidor está rodando.</p>
          <p style="margin-top:10px;color:#83839a;font-size:11px">roda <code>node server.mjs</code> na pasta do app</p>
          <p style="color:#6d6d86;font-size:10.5px;margin-top:10px">\${esc(String(err.message || err))}</p>
          <button class="btn btn-info" id="retry" style="margin-top:18px;height:42px;padding:0 18px">Tentar de novo</button>
        </div>\`;
    }
  }
`;

src = src.slice(0, a) + replacement + src.slice(b);
fs.writeFileSync(file, src);
console.log('load() substituído · bytes:', replacement.length);
