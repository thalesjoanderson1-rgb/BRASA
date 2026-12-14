/* =========================================================
   BRASA · Explorar �· navegação por modelos, categorias e títulos
   Sem frameworks, sem build. Lê data/index.json + catálogos.
   ========================================================= */
(() => {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];

  const SRC_LABEL = {};
  const KIND = {
    modelos: { one: 'Modelo', many: 'Modelos' },
    categorias: { one: 'Categoria', many: 'Categorias' },
    titulos: { one: 'Título', many: 'Títulos' },
  };
  const LETTERS = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ', '#'];
  const CHUNK = 80;
  const MORE = 200;
  const DETAIL_CHUNK = 60;
  const DETAIL_MORE = 120;
  const REDUCED = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  const state = {
    index: null,
    tab: 'modelos',
    q: '',
    req: 0,
    groups: new Map(),
    titleById: new Map(),
    modelKeys: new Set(),
    catKeys: new Set(),
    catalog: null,
    catalogPromise: null,
    activeLetter: null,
    detailItems: null,
  };

  /* ---------------- utilidades ---------------- */

  const nf = new Intl.NumberFormat('pt-BR');

  const esc = (s = '') => String(s).replace(/[<>&"']/g, (c) => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;',
  }[c]));

  const collapse = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

  function cleanName(raw) {
    return collapse(raw)
      .replace(/^[\s\-��·,;:|/\\"'�S⬝���"()[\]]+/, '')
      .replace(/[\s\-��·,;:|/\\"'�S⬝���"()[\]]+$/, '');
  }

  /* Mesma normalização de tools/organize.mjs. */
  function titleCase(raw) {
    return cleanName(raw).replace(/(^|\s)(\S+)/gu, (_m, sep, word) => {
      const hasLower = /\p{Ll}/u.test(word);
      const hasUpper = /\p{Lu}/u.test(word);
      let w = hasUpper && !hasLower ? word.toLocaleLowerCase('pt-BR') : word;
      w = w.replace(/(^|[\s\-_'�"/([.])(\p{L})/gu, (_x, s, ch) => s + ch.toLocaleUpperCase('pt-BR'));
      return sep + w;
    });
  }

  const nameKey = (raw) => {
    const n = titleCase(raw);
    return n ? n.toLocaleLowerCase('pt-BR') : '';
  };

  const fold = (s) => String(s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('pt-BR')
    .trim();

  function letterOf(name) {
    const s = collapse(name).replace(/^[^\p{L}\p{N}]+/u, '');
    const ch = s.match(/[\p{L}\p{N}]/u)?.[0] || '#';
    if (!/\p{L}/u.test(ch)) return '#';
    const base = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleUpperCase('en-US');
    return /^[A-Z]$/.test(base) ? base : '#';
  }

  function initial(name) {
    const ch = String(name || '').match(/\p{L}/u)?.[0];
    return ch ? ch.toLocaleUpperCase('pt-BR') : '?';
  }

  function fmtDur(sec) {
    const s = Math.round(Number(sec) || 0);
    if (!s) return '';
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const p = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${p(m)}:${p(r)}` : `${m}:${p(r)}`;
  }

  function timeAgo(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const diff = (Date.now() - d.getTime()) / 1000;
    if (diff < 3600) return `${Math.max(1, Math.round(diff / 60))} min atrás`;
    if (diff < 86400) return `${Math.round(diff / 3600)} h atrás`;
    if (diff < 86400 * 30) return `${Math.round(diff / 86400)} d atrás`;
    return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
  }

  const srcName = () => '';

  function sourceText() { return ''; }

  function sourcesOfItems() { return ''; }

  function thumbOf(item) {
    if (item && item.thumb) return item.thumb;
    const m = /^([a-z]+)-(.+)$/i.exec(String(item?.id || ''));
    return m ? `assets/thumbs/${m[1]}/${m[2]}.jpg` : '';
  }

  const gidOf = (letter) => `g-${letter === '#' ? 'hash' : letter}`;

  const chevron = '<svg class="chev" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M9.4 6 8 7.4l4.6 4.6L8 16.6 9.4 18l6-6z"/></svg>';
  const backArrow = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M15.4 7.4 14 6l-8 6 8 6 1.4-1.4L9.2 12z"/></svg>';

  /* ---------------- catálogos (lazy) ---------------- */

  function loadCatalogs() {
    if (state.catalog) return Promise.resolve(state.catalog);
    if (state.catalogPromise) return state.catalogPromise;

    state.catalogPromise = (async () => {
      let sources = ['xv', 'clube', 'hotperis'];
      try {
        const m = await fetch('data/sources.json', { cache: 'no-store' });
        if (m.ok) {
          const j = await m.json();
          if (Array.isArray(j.sources) && j.sources.length) sources = j.sources.map((s) => s.key);
        }
      } catch { /* lista padrão */ }

      const packs = await Promise.all(sources.map(async (source) => {
        try {
          const r = await fetch(`data/${source}.json`, { cache: 'no-store' });
          if (!r.ok) return { source, items: [] };
          const d = await r.json();
          return { source, items: Array.isArray(d?.items) ? d.items : [] };
        } catch {
          return { source, items: [] };
        }
      }));

      const items = [];
      const byId = new Map();
      const modelIdx = new Map();
      const catIdx = new Map();
      const seen = new Set();

      const push = (map, key, item) => {
        if (!key) return;
        let list = map.get(key);
        if (!list) { list = []; map.set(key, list); }
        list.push(item);
      };

      for (const pack of packs) {
        for (const raw of pack.items) {
          if (!raw || typeof raw !== 'object') continue;
          const id = String(raw.id || '').trim();
          const title = collapse(raw.title);
          if (!id || !title || seen.has(id)) continue;
          seen.add(id);

          const source = sources.includes(raw.source) ? raw.source : pack.source;
          const item = { ...raw, id, title, source };
          item._t = Date.parse(item.date) || 0;
          items.push(item);
          byId.set(id, item);

          for (const m of Array.isArray(raw.models) ? raw.models : []) push(modelIdx, nameKey(m), item);
          for (const g of Array.isArray(raw.genres) ? raw.genres : []) push(catIdx, nameKey(g), item);
        }
      }

      const byDate = (a, b) => b._t - a._t;
      for (const list of modelIdx.values()) list.sort(byDate);
      for (const list of catIdx.values()) list.sort(byDate);

      state.catalog = { items, byId, modelIdx, catIdx };
      return state.catalog;
    })();

    return state.catalogPromise;
  }

  /* ---------------- render: lista ---------------- */

  function entriesFor(tab) {
    const q = fold(state.q);
    const groups = new Map();
    const add = (letter, entry) => {
      if (!groups.has(letter)) groups.set(letter, []);
      groups.get(letter).push(entry);
    };

    if (tab === 'titulos') {
      for (const group of state.index.titles) {
        for (const t of group.items) {
          if (q && !fold(t.title).includes(q)) continue;
          add(group.letter, t);
        }
      }
    } else {
      const list = tab === 'categorias' ? state.index.categories : state.index.models;
      for (const entry of list) {
        if (q && !fold(entry.name).includes(q)) continue;
        add(letterOf(entry.name), entry);
      }
    }
    return groups;
  }

  function rowHTML(kind, entry) {
    if (kind === 'titulos') {
      return `<button class="row title-row" data-key="${esc(entry.id)}" title="${esc(entry.title)}">
        <span class="ava play" aria-hidden="true"><svg viewBox="0 0 24 24" width="11" height="11"><path fill="currentColor" d="M8 5v14l11-7z"/></svg></span>
        <span class="row-main">
          <span class="row-name">${esc(entry.title)}</span>
          <span class="row-sub">${esc(srcName(entry.source))}</span>
        </span>
        ${chevron}
      </button>`;
    }
    const isCat = kind === 'categorias';
    return `<button class="row" data-key="${esc(entry.key)}" title="${esc(entry.name)}">
      <span class="ava${isCat ? ' cat' : ''}" aria-hidden="true">${isCat ? '#' : esc(initial(entry.name))}</span>
      <span class="row-main">
        <span class="row-name">${esc(entry.name)}</span>
        <span class="row-sub">${esc(sourceText(entry.sources))}</span>
      </span>
      <span class="row-count">${nf.format(entry.count)}</span>
      ${chevron}
    </button>`;
  }

  function rowsHTML(kind, entries, from, to) {
    return entries.slice(from, to).map((e) => rowHTML(kind, e)).join('');
  }

  function groupHTML(kind, letter, entries) {
    const shown = Math.min(CHUNK, entries.length);
    const left = entries.length - shown;
    return `<section class="group" id="${gidOf(letter)}" data-letter="${letter}">
      <h2 class="group-head"><span class="gh-letter">${esc(letter)}</span><span class="gh-count">${nf.format(entries.length)}</span></h2>
      <div class="rows">${rowsHTML(kind, entries, 0, shown)}</div>
      ${left > 0 ? `<button class="more" data-letter="${esc(letter)}">Mostrar mais ${nf.format(Math.min(MORE, left))}</button>` : ''}
    </section>`;
  }

  function emptyHTML(title, text) {
    return `<div class="empty">
      <svg viewBox="0 0 24 24" width="38" height="38" aria-hidden="true"><path fill="currentColor" d="M10 4a6 6 0 1 0 3.9 10.5l4.3 4.3 1.4-1.4-4.3-4.3A6 6 0 0 0 10 4zm0 2a4 4 0 1 1 0 8 4 4 0 0 1 0-8z"/></svg>
      <b>${esc(title)}</b><p>${text}</p>
    </div>`;
  }

  function sortedLetters(groups) {
    return LETTERS.filter((L) => groups.has(L));
  }

  function renderAlpha(groups) {
    $('#alpha').innerHTML = LETTERS.map((L) => {
      const on = groups.has(L);
      return `<button type="button" data-letter="${L}"${on ? '' : ' disabled'} aria-label="Ir para ${L === '#' ? 'números e símbolos' : L}">${L}</button>`;
    }).join('');
    state.activeLetter = null;
  }

  function renderList() {
    state.req += 1;
    state.detailItems = null;
    const groups = entriesFor(state.tab);
    state.groups = groups;
    const letters = sortedLetters(groups);
    renderAlpha(groups);

    let total = 0;
    for (const list of groups.values()) total += list.length;

    const kind = KIND[state.tab];
    const label = total === 1 ? kind.one.toLowerCase() : kind.many.toLowerCase();
    const hint = state.q
      ? `${nf.format(total)} ${label} para �S${esc(state.q)}⬝`
      : `${nf.format(total)} ${label} · ${letters.length} ${letters.length === 1 ? 'letra' : 'letras'}`;

    const avg = state.index?.stats?.avgDuration;
    const hintHTML = `<p class="hint" aria-live="polite"><span>${hint}&nbsp;</span>${avg && !state.q ? `<span class="hint-avg">média ${fmtDur(avg)}</span>` : ''}</p>`;

    $('#view').innerHTML = total
      ? hintHTML + letters.map((L) => groupHTML(state.tab, L, groups.get(L))).join('')
      : hintHTML + emptyHTML(
        state.q ? 'Nada encontrado' : 'Nada por aqui',
        state.q
          ? `Nenhum resultado para �S${esc(state.q)}⬝. Tente outro nome.`
          : 'O índice está vazio. Rode <code>node tools/organize.mjs</code> e recarregue.',
      );

    $('#clear').hidden = !state.q;
    $('#to-top').hidden = window.scrollY < 500;
    updateActiveLetter();
  }

  function showMore(btn) {
    const letter = btn.dataset.letter;
    const entries = state.groups.get(letter);
    if (!entries) return;
    const rows = btn.previousElementSibling;
    if (!rows) return;
    const from = rows.children.length;
    rows.insertAdjacentHTML('beforeend', rowsHTML(state.tab, entries, from, from + MORE));
    const left = entries.length - rows.children.length;
    if (left > 0) btn.textContent = `Mostrar mais ${nf.format(Math.min(MORE, left))}`;
    else btn.remove();
  }

  /* ---------------- render: detalhe ---------------- */

  function skeletonGrid(n = 8) {
    return `<div class="cards">${Array.from({ length: n }, () => `
      <article class="card sk" aria-hidden="true">
        <div class="card-art"></div>
        <p class="sk-line"></p><p class="sk-line short"></p>
      </article>`).join('')}</div>`;
  }

  function cardHTML(item) {
    const dur = fmtDur(item.duration);
    const thumb = thumbOf(item);
    const sub = [item.primary, timeAgo(item.date)].filter(Boolean).join(' · ') || srcName(item.source);
    return `<article class="card">
      <div class="card-art">
        <span class="card-ph" aria-hidden="true">${esc(initial(item.title))}</span>
        ${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy" decoding="async" onerror="this.remove()">` : ''}
        ${dur ? `<span class="dur">${dur}</span>` : ''}
      </div>
      <p class="card-name" title="${esc(item.title)}">${esc(item.title)}</p>
      <p class="card-sub">${esc(sub)}</p>
    </article>`;
  }

  function renderNotFound(tab) {
    const kind = KIND[tab] || KIND.modelos;
    $('#view').innerHTML = `<div class="dhead">
        <a class="back" href="#/${tab}">${backArrow}<span>${kind.many}</span></a>
      </div>
      ${emptyHTML('Não encontrado', `Esse ${kind.one.toLowerCase()} saiu do índice. Gere de novo com <code>node tools/organize.mjs</code>.`)}`;
    document.title = 'Não encontrado · BRASA';
  }

  async function renderDetail(tab, key) {
    const req = ++state.req;
    state.detailItems = null;
    const kind = KIND[tab] || KIND.modelos;

    let entry = null;
    if (tab === 'titulos') {
      entry = state.titleById.get(key) || null;
    } else {
      const list = tab === 'categorias' ? state.index.categories : state.index.models;
      entry = list.find((x) => x.key === key) || null;
    }
    if (!entry) { renderNotFound(tab); return; }

    const name = entry.name || entry.title;
    const meta = tab === 'titulos'
      ? [srcName(entry.source), entry.id].filter(Boolean).join(' · ')
      : `${nf.format(entry.count)} ${entry.count === 1 ? 'vídeo' : 'vídeos'}`;

    $('#view').innerHTML = `<div class="dhead">
        <a class="back" href="#/${tab}">${backArrow}<span>${kind.many}</span></a>
        <p class="kicker">${kind.one}</p>
        <h1 class="dtitle">${esc(name)}</h1>
        <p class="dmeta" id="dmeta">${esc(meta)}</p>
      </div>
      <div id="dbody">${skeletonGrid(tab === 'titulos' ? 1 : 8)}</div>`;

    document.title = `${name} · BRASA`;
    window.scrollTo({ top: 0, behavior: 'auto' });

    let cat = null;
    let failed = false;
    try {
      cat = await loadCatalogs();
    } catch {
      failed = true;
    }
    if (req !== state.req) return;

    if (tab === 'titulos') {
      const item = cat?.byId.get(entry.id) || null;
      renderSingle(entry, item);
      return;
    }

    let items = [];
    if (cat) {
      const idx = tab === 'modelos' ? cat.modelIdx : cat.catIdx;
      items = idx.get(key) || [];
    }

    let sampled = false;
    if (!items.length && Array.isArray(entry.sampleIds) && entry.sampleIds.length) {
      sampled = true;
      items = entry.sampleIds
        .map((id) => cat?.byId.get(id) || null)
        .filter(Boolean);
    }

    const dmeta = $('#dmeta');
    if (dmeta) {
      const n = items.length || entry.count;
      dmeta.textContent = `${nf.format(n)} ${n === 1 ? 'vídeo' : 'vídeos'}${sourcesOfItems(items) || (entry.sources ? `` : '')}`;
    }

    const body = $('#dbody');
    if (!body) return;

    if (!items.length) {
      body.innerHTML = emptyHTML(
        'Sem vídeos',
        failed
          ? 'Não consegui carregar os catálogos agora. Recarregue a página.'
          : 'Esse nome ainda não tem vídeos no catálogo.',
      );
      return;
    }

    state.detailItems = items;

    const shown = Math.min(DETAIL_CHUNK, items.length);
    const note = sampled && items.length < entry.count
      ? `<p class="note">Mostrando ${items.length} de ${nf.format(entry.count)} �· catálogo não carregado.</p>`
      : '';
    const left = items.length - shown;

    body.innerHTML = `${note}
      <div class="cards" id="dcards">${items.slice(0, shown).map(cardHTML).join('')}</div>
      ${left > 0 ? `<button class="more" type="button" data-detail="1">Mostrar mais ${nf.format(Math.min(DETAIL_MORE, left))}</button>` : ''}`;
  }

  function showMoreDetail(btn) {
    const items = state.detailItems;
    const box = document.getElementById('dcards');
    if (!items || !box) return;
    const from = box.children.length;
    box.insertAdjacentHTML('beforeend', items.slice(from, from + DETAIL_MORE).map(cardHTML).join(''));
    const left = items.length - box.children.length;
    if (left > 0) btn.textContent = `Mostrar mais ${nf.format(Math.min(DETAIL_MORE, left))}`;
    else btn.remove();
  }

  function renderSingle(entry, item) {
    const it = item || {
      id: entry.id,
      title: entry.title,
      source: entry.source,
      genres: [],
      models: [],
      duration: 0,
      date: '',
      desc: '',
    };

    const dur = fmtDur(it.duration);
    const thumb = thumbOf(it);
    const meta = [dur, it.date ? timeAgo(it.date) : '', srcName(it.source)].filter(Boolean).join(' · ');

    const chips = [];
    for (const g of Array.isArray(it.genres) ? it.genres : []) {
      const key = nameKey(g);
      if (state.catKeys.has(key)) chips.push(`<button class="chip" data-route="categorias" data-key="${esc(key)}">${esc(titleCase(g))}</button>`);
    }
    for (const m of Array.isArray(it.models) ? it.models : []) {
      const key = nameKey(m);
      if (state.modelKeys.has(key)) chips.push(`<button class="chip is-model" data-route="modelos" data-key="${esc(key)}">${esc(titleCase(m))}</button>`);
    }

    const body = $('#dbody');
    if (!body) return;
    body.innerHTML = `<article class="single">
      <div class="single-art">
        <span class="card-ph" aria-hidden="true">${esc(initial(it.title))}</span>
        ${thumb ? `<img src="${esc(thumb)}" alt="" decoding="async" onerror="this.remove()">` : ''}
        ${dur ? `<span class="dur">${dur}</span>` : ''}
      </div>
      <p class="single-meta">${esc(meta || 'Vídeo')}</p>
      ${chips.length ? `<div class="chips">${chips.join('')}</div>` : ''}
      ${it.desc ? `<p class="desc">${esc(it.desc)}</p>` : ''}
    </article>`;
  }

  /* ---------------- rota ---------------- */

  function parseHash() {
    const raw = location.hash.replace(/^#\/?/, '');
    const parts = raw.split('/');
    const tab = KIND[parts[0]] ? parts[0] : 'modelos';
    const sub = parts.length > 1 ? decodeURIComponent(parts.slice(1).join('/')) : '';
    return { tab, sub };
  }

  function renderTabs() {
    $$('.tab').forEach((b) => {
      const on = b.dataset.tab === state.tab;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  function renderRoute() {
    if (!state.index) return;
    const { tab, sub } = parseHash();
    state.tab = tab;
    document.body.classList.toggle('detail', !!sub);
    renderTabs();
    $('#q').value = state.q;
    $('#clear').hidden = !state.q;
    if (sub) {
      renderDetail(tab, sub);
    } else {
      renderList();
    }
  }

  function updateSummary() {
    const s = state.index.stats;
    $('#sum-videos').textContent = nf.format(s.videos);
    $('#sum-models').textContent = nf.format(s.models);
    $('#sum-cats').textContent = nf.format(s.categories);
    $('#sum-avg').textContent = fmtDur(s.avgDuration) || '�·';
    $('#n-modelos').textContent = nf.format(s.models);
    $('#n-categorias').textContent = nf.format(s.categories);
    $('#n-titulos').textContent = nf.format(s.videos);

    const when = state.index.generated
      ? new Date(state.index.generated).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' })
      : '';
    const srcs = Object.entries(s.sources || {}).filter(([, n]) => n > 0).map(([k, n]) => `${srcName(k)} ${nf.format(n)}`);
    $('#foot-info').textContent = [when ? `Índice de ${when}` : 'Índice local', srcs.join(' · ')].filter(Boolean).join(' · ');
  }

  function updateActiveLetter() {
    const groups = $$('#view .group');
    if (!groups.length) return;
    let current = groups[0].dataset.letter;
    for (const g of groups) {
      if (g.getBoundingClientRect().top <= 172) current = g.dataset.letter;
      else break;
    }
    if (current !== state.activeLetter) {
      state.activeLetter = current;
      $$('#alpha button').forEach((b) => b.classList.toggle('on', b.dataset.letter === current));
    }
  }

  /* ---------------- eventos ---------------- */

  function bind() {
    const view = $('#view');
    const search = $('#q');
    const alpha = $('#alpha');
    const clear = $('#clear');

    view.addEventListener('click', (ev) => {
      const moreDetail = ev.target.closest('[data-detail]');
      if (moreDetail) { showMoreDetail(moreDetail); return; }

      const more = ev.target.closest('.more');
      if (more) { showMore(more); return; }

      const chip = ev.target.closest('.chip[data-route]');
      if (chip) {
        location.hash = `#/${chip.dataset.route}/${encodeURIComponent(chip.dataset.key)}`;
        return;
      }

      const row = ev.target.closest('.row[data-key]');
      if (row) {
        location.hash = `#/${state.tab}/${encodeURIComponent(row.dataset.key)}`;
      }
    });

    alpha.addEventListener('click', (ev) => {
      const b = ev.target.closest('button[data-letter]');
      if (!b || b.disabled) return;
      const target = document.getElementById(gidOf(b.dataset.letter));
      if (target) target.scrollIntoView({ behavior: REDUCED ? 'auto' : 'smooth', block: 'start' });
    });

    $$('.tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.tab;
        state.q = '';
        search.value = '';
        clear.hidden = true;
        const hash = `#/${tab}`;
        if (location.hash === hash) renderRoute();
        else location.hash = hash;
      });
    });

    search.addEventListener('input', () => {
      state.q = search.value;
      clear.hidden = !state.q;
      if (!document.body.classList.contains('detail')) renderList();
    });

    clear.addEventListener('click', () => {
      state.q = '';
      search.value = '';
      clear.hidden = true;
      search.focus();
      if (!document.body.classList.contains('detail')) renderList();
    });

    window.addEventListener('hashchange', renderRoute);

    window.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        if (state.q) {
          state.q = '';
          search.value = '';
          clear.hidden = true;
          if (!document.body.classList.contains('detail')) renderList();
        } else if (document.body.classList.contains('detail')) {
          location.hash = `#/${state.tab}`;
        }
      }
    });

    let ticking = false;
    window.addEventListener('scroll', () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        ticking = false;
        if (!document.body.classList.contains('detail')) updateActiveLetter();
        $('#to-top').hidden = window.scrollY < 500;
      });
    }, { passive: true });

    $('#to-top').addEventListener('click', () => window.scrollTo({ top: 0, behavior: REDUCED ? 'auto' : 'smooth' }));
  }

  /* ---------------- boot ---------------- */

  async function boot() {
    $('#view').innerHTML = `<p class="hint"><span>Carregando índice⬦</span></p>${skeletonGrid(4)}`;

    try {
      const r = await fetch('data/index.json', { cache: 'no-store' });
      if (!r.ok) throw new Error(`data/index.json �  HTTP ${r.status}`);
      state.index = await r.json();
    } catch (err) {
      $('#view').innerHTML = emptyHTML(
        'Índice indisponível',
        `Gere o arquivo com <code>node tools/organize.mjs</code> e recarregue.<br><span class="err">${esc(err.message)}</span>`,
      );
      return;
    }

    for (const m of state.index.models || []) state.modelKeys.add(m.key);
    for (const c of state.index.categories || []) state.catKeys.add(c.key);
    for (const group of state.index.titles || []) {
      for (const t of group.items) state.titleById.set(t.id, t);
    }

    updateSummary();
    bind();

    if (!location.hash) history.replaceState(null, '', '#/modelos');
    renderRoute();
  }

  boot();
})();
