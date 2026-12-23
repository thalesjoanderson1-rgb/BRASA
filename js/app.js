/* =========================================================
   NOVA — app de celular
   catálogo local (xv + clube) com HLS/MP4 via proxy do server
   ========================================================= */
(() => {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];

  const LS_SAVED = 'nova.saved';
  const LS_PROG = 'nova.progress';
  const LS_SERVER = 'nova.server';
  const LS_SERVERS = 'nova.servers';

  const BOOT = (window.BRASA_BOOT && typeof window.BRASA_BOOT === 'object') ? window.BRASA_BOOT : {};

  const normServer = (v) => String(v || '').trim().replace(/\/+$/, '');

  /* o app é 100% nativo: nada de servidor no PC. resíduos antigos no localStorage são ignorados */
  const SERVER = () => {
    try { if (localStorage.getItem(LS_SERVER)) { localStorage.removeItem(LS_SERVER); localStorage.removeItem(LS_SERVERS); } } catch { /* privado */ }
    return '';
  };

  function readText(key) {
    try { return localStorage.getItem(key) || ''; } catch { return ''; }
  }

  const url = (p) => `${SERVER()}${String(p).startsWith('/') ? p : '/' + p}`;

  /* proxy de mídia dentro do app (LocalProxy.java): 127.0.0.1:8791..8795 */
  let localProxyBase = '';
  async function findLocalProxy() {
    if (localProxyBase) return localProxyBase;
    for (let p = 8791; p <= 8795; p++) {
      try {
        const r = await fetch(`http://127.0.0.1:${p}/ping`, { cache: 'no-store' });
        if (r.ok) {
          const j = await r.json().catch(() => null);
          if (j && j.local) { localProxyBase = `http://127.0.0.1:${p}`; return localProxyBase; }
        }
      } catch { /* porta fechada */ }
    }
    return '';
  }
  const MEDIA_BASE = () => localProxyBase || SERVER() || '';

  /* ---------- descoberta do servidor (IP do PC muda com DHCP) ---------- */

  function rememberServer(base) {
    const b = normServer(base);
    if (!b) return;
    try { localStorage.setItem(LS_SERVER, b); } catch { /* privado */ }
    const known = readJSON(LS_SERVERS, []).map(normServer).filter(Boolean);
    const next = [b, ...known.filter((x) => x !== b)].slice(0, 6);
    try { localStorage.setItem(LS_SERVERS, JSON.stringify(next)); } catch { /* privado */ }
  }

  function serverCandidates() {
    const list = [readText(LS_SERVER), ...readJSON(LS_SERVERS, []), BOOT.server, ...(BOOT.servers || [])];
    return [...new Set(list.map(normServer).filter(Boolean))];
  }

  /* ping curto: só responde o nosso servidor */
  async function pingServer(base, ms = 1400) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), ms);
    try {
      const r = await fetch(normServer(base) + '/ping', { signal: ctl.signal, cache: 'no-store' });
      if (!r.ok) return false;
      const j = await r.json().catch(() => null);
      return !!(j && j.app === 'brasa');
    } catch { return false; }
    finally { clearTimeout(timer); }
  }

  const subnetOf = (base) => {
    const m = /^https?:\/\/(\d+\.\d+\.\d+)\.\d+(?::(\d+))?/.exec(normServer(base));
    return m ? { net: m[1], port: m[2] || '80' } : null;
  };

  /* varredura do /24 quando o IP do PC mudou */
  async function sweepSubnet(net, port) {
    const hosts = [];
    for (let i = 1; i <= 254; i++) hosts.push(`http://${net}.${i}:${port}`);
    const probe = async (batch) => {
      const hits = await Promise.all(batch.map(async (h) => ((await pingServer(h, 700)) ? h : null)));
      return hits.find(Boolean) || null;
    };
    for (let i = 0; i < hosts.length; i += 64) {
      const found = await probe(hosts.slice(i, i + 64));
      if (found) return found;
    }
    return null;
  }

  let serverReady = null;

  async function resolveServer(force) {
    if (serverReady && !force) return serverReady;
    serverReady = (async () => {
      const cands = serverCandidates();
      const hits = await Promise.all(cands.map(async (b) => ((await pingServer(b)) ? b : null)));
      const good = hits.find(Boolean);
      if (good) { rememberServer(good); return good; }

      const nets = [...new Set(cands.map(subnetOf).filter(Boolean).map((x) => `${x.net}:${x.port}`))];
      for (const key of nets) {
        const [net, port] = key.split(':');
        const found = await sweepSubnet(net, port);
        if (found) { rememberServer(found); return found; }
      }
      return null;
    })();
    const res = await serverReady;
    if (!res) serverReady = null;
    return res;
  }

  const state = {
    items: [],
    cats: [],
    models: [],
    sources: {},
    sourceCounts: {},
    src: 'all',
    tab: 'videos',
    model: null,
    view: 'home',
    cat: 'all',
    q: '',
    saved: new Set(readJSON(LS_SAVED, [])),
    progress: readJSON(LS_PROG, {}),
    heroIndex: 0,
    profile: readJSON('brasa.profile', { name: 'He', color: '#ff4438' }),
    editingProfile: false,
    key: { ok: false, daysLeft: 0, plan: null },
    showKeyForm: false,
    showServerForm: false,
    searchLimit: 60,
    lastView: null,
    searchTimer: null,
  };

  function readJSON(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
  }
  function writeJSON(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* quota */ }
  }

  /* ---------------- formato ---------------- */

  const clock = (s) => {
    s = Math.max(0, Math.floor(Number(s) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const p = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${p(m)}:${p(sec)}` : `${m}:${p(sec)}`;
  };

  const fmtDur = (s) => (Number(s) > 0 ? clock(s) : '--:--');

  const fmtNum = (n) => Number(n || 0).toLocaleString('pt-BR');

  const fmtCount = (n) => (n >= 10000 ? `${(n / 1000).toFixed(1).replace('.', ',')} mil` : fmtNum(n));

  const isEN = () => (window.BRASA_I18N?.getLang?.() === 'en');

  const timeAgo = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const diff = Math.max(0, (Date.now() - d.getTime()) / 1000);
    const en = isEN();

    if (diff < 60) return en ? 'now' : 'agora';
    if (diff < 3600) return en ? `${Math.max(1, Math.round(diff / 60))} min ago` : `${Math.max(1, Math.round(diff / 60))} min atrás`;
    if (diff < 86400) return en ? `${Math.round(diff / 3600)} h ago` : `${Math.round(diff / 3600)} h atrás`;
    if (diff < 86400 * 30) return en ? `${Math.round(diff / 86400)} d ago` : `${Math.round(diff / 86400)} d atrás`;
    return d.toLocaleDateString(en ? 'en-US' : 'pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
  };

  const esc = (s = '') => String(s).replace(/[<>&"']/g, (c) => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;'
  }[c]));

  const norm = (s = '') => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  /* capas em folhas (sprite): thumb = "assets/thumbs/sheet_0000.webp#12" */
  const SPRITE_N = 10;

  const thumbInfo = (item) => {
    const t = (item && item.thumb) || '';
    if (!t) return null;
    const cut = t.indexOf('#');
    const path = cut >= 0 ? t.slice(0, cut) : t;
    const src = /^(https?:|data:)/i.test(path) ? path : url(path);
    if (cut < 0) return { src, sprite: false, pos: '' };
    const cell = Number(t.slice(cut + 1)) || 0;
    const col = cell % SPRITE_N;
    const row = Math.floor(cell / SPRITE_N);
    const step = 100 / (SPRITE_N - 1);
    return { src, sprite: true, pos: `${(col * step).toFixed(2)}% ${(row * step).toFixed(2)}%` };
  };

  const thumbOf = (item) => {
    const info = thumbInfo(item);
    return info ? info.src : '';
  };

  const bgStyle = (info) => {
    if (!info) return '';
    const u = `background-image:url('${esc(info.src)}');`;
    if (!info.sprite) return u;
    return `${u}background-size:${SPRITE_N * 100}% ${SPRITE_N * 100}%;background-position:${info.pos};background-repeat:no-repeat;`;
  };

  const artBoxStyle = (el, info) => {
    if (!el) return;
    if (!info) {
      el.style.backgroundImage = 'none';
      return;
    }
    el.style.backgroundImage = `url('${info.src}')`;
    if (info.sprite) {
      el.style.backgroundSize = `${SPRITE_N * 100}% ${SPRITE_N * 100}%`;
      el.style.backgroundPosition = info.pos;
      el.style.backgroundRepeat = 'no-repeat';
    } else {
      el.style.backgroundSize = '';
      el.style.backgroundPosition = '';
      el.style.backgroundRepeat = '';
    }
  };
  const progOf = (item) => state.progress[item.id] || 0;

  const niceName = (s) => String(s || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/(^|\s)\S/g, (c) => c.toUpperCase());

  const PLAY_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M8 5v14l11-7z"/></svg>';
  const INFO_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M11 7h2v2h-2V7zm0 4h2v6h-2v-6z"/><path fill="currentColor" fill-rule="evenodd" d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 2a8 8 0 1 1 0 16 8 8 0 0 1 0-16z"/></svg>';
  const FS_EXPAND = '<svg viewBox="0 0 24 24" width="21" height="21" aria-hidden="true"><path fill="currentColor" d="M4 9V4h5v2H6v3H4zm11-5h5v5h-2V6h-3V4zM4 15h2v3h3v2H4v-5zm14 0h2v5h-5v-2h3v-3z"/></svg>';
  const FS_COMPRESS = '<svg viewBox="0 0 24 24" width="21" height="21" aria-hidden="true"><path fill="currentColor" d="M9 4h2v7H4V9h5V4zm4 0h2v5h5v2h-7V4zM4 15h7v7H9v-5H4v-2zm9 0h7v2h-5v5h-2v-7z"/></svg>';

  /* ---------------- toast ---------------- */

  let toastTimer;
  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('on'), 2200);
  }

  /* ---------------- cards ---------------- */

  function cardHTML(item) {
    const p = progOf(item);
    const info = thumbInfo(item);
    return `
      <article class="card" data-id="${esc(item.id)}" role="button" tabindex="0" aria-label="${esc(item.title)}">
        <div class="card-art${info ? '' : ' ph'}">
          ${info ? (info.sprite
            ? `<div class="card-img ok sprite-img" style="${bgStyle(info)}" aria-hidden="true"></div>`
            : `<img class="card-img" src="${esc(info.src)}" alt="" loading="lazy" decoding="async" draggable="false" />`) : ''}
          ${item.duration ? `<span class="dur">${fmtDur(item.duration)}</span>` : ''}
          <span class="card-play" aria-hidden="true"><svg viewBox="0 0 24 24" width="13" height="13"><path fill="currentColor" d="M8 5v14l11-7z"/></svg></span>
          ${p > 0 ? `<div class="card-bar"><i style="width:${Math.min(100, p * 100).toFixed(0)}%"></i></div>` : ''}
        </div>
        <p class="card-name">${esc(item.title)}</p>
        <div class="card-sub">${esc([item.primary, timeAgo(item.date)].filter(Boolean).join(' · '))}</div>
      </article>`;
  }

  const gridHTML = (items) => `<div class="grid2">${items.map(cardHTML).join('')}</div>`;
  const stripHTML = (items) => `<div class="strip">${items.map(cardHTML).join('')}</div>`;

  const sectionHTML = (title, count, inner) => `
    <section class="section">
      <div class="section-head"><h2>${esc(title)}</h2><span>${esc(count)}</span></div>
      ${inner}
    </section>`;

  /* amostra espalhada pelo catálogo — evita rows repetidas */
  function pick(arr, n) {
    if (arr.length <= n) return arr;
    const step = arr.length / n;
    return Array.from({ length: n }, (_, i) => arr[Math.floor(i * step)]);
  }

  /* ---------------- hero ---------------- */

  const HERO_COUNT = 3;

  const heroItems = () => state.items.slice(0, HERO_COUNT);
  const heroSel = () => {
    const n = heroItems().length;
    return n ? state.heroIndex % n : 0;
  };

  function heroInnerHTML(item) {
    const p = progOf(item);
    const models = (item.models || []).slice(0, 2).join(', ');
    return `
      <div class="hero-kick"><i class="dot"></i> EM ALTA · <b>${esc((item.primary || item.source).toUpperCase())}</b></div>
      <h1 class="hero-title">${esc(item.title)}</h1>
      <div class="hero-meta">
        <span class="pill">18</span>
        <span>${item.duration ? fmtDur(item.duration) : 'HD'}</span>
        ${timeAgo(item.date) ? `<em>•</em><span>${esc(timeAgo(item.date))}</span>` : ''}
        ${models ? `<em>•</em><span class="mdl">${esc(models)}</span>` : ''}
      </div>
      <div class="hero-btns">
        <button class="btn btn-play" data-play="${esc(item.id)}">${PLAY_ICON}${p > 0 ? 'Continuar' : 'Assistir'}</button>
        <button class="btn btn-info" data-info="${esc(item.id)}">${INFO_ICON}Info</button>
      </div>`;
  }

  function dotsHTML(list, sel) {
    return list.map((_, k) => `
      <button class="dot ${k === sel ? 'on' : ''}" data-hero="${k}" aria-label="Destaque ${k + 1}"
        aria-pressed="${k === sel}"></button>`).join('');
  }

  function heroHTML() {
    const list = heroItems();
    if (!list.length) return '';
    const sel = heroSel();
    const item = list[sel];
    const art = thumbInfo(item);
    return `
      <section class="hero" id="hero" aria-label="Destaque">
        <div class="hero-art" id="hero-art"${art ? ` style="${bgStyle(art)}"` : ''}></div>
        <div class="hero-fade"></div>
        <div class="hero-in" id="hero-in">${heroInnerHTML(item)}</div>
        <div class="hero-dots" id="hero-dots">${dotsHTML(list, sel)}</div>
      </section>`;
  }

  function renderHeroSwap() {
    const list = heroItems();
    if (!list.length || state.view !== 'home') return;
    const art = $('#hero-art');
    const box = $('#hero-in');
    const dots = $('#hero-dots');
    if (!art || !box || !dots) return;

    const sel = heroSel();
    const item = list[sel];
    const info = thumbInfo(item);
    const src = info ? info.src : '';

    art.classList.add('swap');
    const commit = () => {
      artBoxStyle(art, info);
      requestAnimationFrame(() => art.classList.remove('swap'));
    };
    if (src) {
      const pre = new Image();
      pre.onload = commit;
      pre.onerror = commit;
      pre.src = src;
    } else {
      commit();
    }

    box.classList.add('swap');
    setTimeout(() => {
      if (!box.isConnected) return;
      box.innerHTML = heroInnerHTML(item);
      box.classList.remove('swap');
    }, 170);

    dots.innerHTML = dotsHTML(list, sel);
  }

  let heroTimer;
  function startHero() {
    clearInterval(heroTimer);
    heroTimer = setInterval(() => {
      if (state.view !== 'home' || !heroItems().length) return;
      state.heroIndex = (state.heroIndex + 1) % heroItems().length;
      renderHeroSwap();
    }, 8000);
  }

  /* ---------------- views ---------------- */

  function viewHome() {
    const it = state.items;
    const resume = it.filter((x) => progOf(x) > 0.01)
      .sort((a, b) => progOf(b) - progOf(a));

    const cats = (state.cats || []).filter((c) => c.n >= 3);
    const rows = cats.slice(0, 8).map((c) => {
      const all = it.filter((x) => x.genres.some((g) => g.toLowerCase() === c.name.toLowerCase()));
      return all.length >= 3 ? sectionHTML(c.name, `${fmtNum(all.length)} ${isEN() ? 'videos' : 'vídeos'}`, stripHTML(pick(all, 24))) : '';
    }).join('');

    const long = pick(it.filter((x) => (x.duration || 0) > 1500), 24);

    const topModels = (state.models || []).filter((m) => m.count >= 2).slice(0, 18);
    const modelStrip = topModels.length
      ? sectionHTML('Modelos em alta', `${topModels.length}`, `<div class="mstrip">${topModels.map((m) => `
          <button class="mchip" data-model="${esc(m.name)}">
            <b>${esc(m.name)}</b><span>${fmtNum(m.count)}</span>
          </button>`).join('')}</div>`)
      : '';

    return `
      ${heroHTML()}
      ${resume.length ? sectionHTML('Continuar assistindo', `${resume.length}`, stripHTML(resume.slice(0, 20))) : ''}
      ${it.length ? sectionHTML('Novos', `${fmtNum(it.length)}`, stripHTML(it.slice(0, 24))) : ''}
      ${window.BRASA_ADS?.slot('home') || ''}
      ${modelStrip}
      ${long.length >= 3 ? sectionHTML('Pornô longo', `${long.length}`, stripHTML(long)) : ''}
      ${rows}`;
  }

  /* ---- busca ---- */

  function searchHits() {
    const terms = norm(state.q.trim());
    const tokens = terms.split(/\s+/).filter(Boolean);
    const model = state.model ? state.model.toLowerCase() : '';
    const cat = state.cat.toLowerCase();

    return state.items.filter((it) => {
      if (state.src !== 'all' && it.source !== state.src) return false;
      if (model && !(it.models || []).some((m) => norm(niceName(m)) === norm(state.model))) return false;
      if (state.cat !== 'all' && !it.genres.some((g) => g.toLowerCase() === cat)) return false;
      if (!tokens.length) return true;
      return tokens.every((t) => it._s.includes(t));
    });
  }

  function resultTitle() {
    const q = state.q.trim();
    if (q) return `“${q}”`;
    if (state.model) return state.model;
    if (state.cat !== 'all') return state.cat;
    return 'Catálogo';
  }

  function emptyHTML() {
    const q = state.q.trim();
    const sugg = (state.cats || []).filter((c) => c.n >= 3).slice(0, 4);
    return `
      <div class="empty">
        <div class="empty-ic">
          <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path fill="currentColor" d="M10 4a6 6 0 1 0 3.9 10.5l4.3 4.3 1.4-1.4-4.3-4.3A6 6 0 0 0 10 4zm0 2a4 4 0 1 1 0 8 4 4 0 0 1 0-8z"/></svg>
        </div>
        <b>${q ? `Nada com “${esc(q)}”` : 'Nada por aqui'}</b>
        <p>${q ? 'Tenta outra palavra, modelo ou categoria.' : 'Ajusta os filtros pra ver o catálogo.'}</p>
        <div class="sugg">${sugg.map((c) => `<button class="chip" data-cat="${esc(c.name)}">${esc(c.name)}</button>`).join('')}</div>
        <button class="btn btn-info" id="clear-filters" style="height:40px;padding:0 18px">Limpar filtros</button>
      </div>`;
  }

  function resultsHTML(hits) {
    if (!hits.length) return emptyHTML();
    const limit = state.searchLimit || 60;
    const shown = hits.slice(0, limit);
    return gridHTML(shown) + (hits.length > limit
      ? `<div class="more-wrap"><button class="btn btn-info" id="more">Ver mais ${fmtNum(hits.length - limit)}</button></div>`
      : '');
  }

  function viewSearch() {
    const seg = `
      <div class="seg" role="tablist" aria-label="Tipo de busca">
        ${[['videos', 'Vídeos'], ['cats', 'Categorias'], ['models', 'Modelos']]
          .map(([k, l]) => `<button class="seg-btn ${state.tab === k ? 'on' : ''}" data-tab="${k}" role="tab" aria-selected="${state.tab === k}">${l}</button>`)
          .join('')}
      </div>`;

    if (state.tab === 'models') return seg + viewModels();
    if (state.tab === 'cats') return seg + viewCats();

    const cats = (state.cats || []).filter((c) => c.n >= 3).slice(0, 12);
    const chips = [`<button class="chip ${state.cat === 'all' ? 'on' : ''}" data-cat="all" aria-pressed="${state.cat === 'all'}">Todas</button>`]
      .concat(cats.map((c) => `<button class="chip ${state.cat === c.name ? 'on' : ''}" data-cat="${esc(c.name)}" aria-pressed="${state.cat === c.name}">${esc(c.name)}</button>`))
      .join('');

    const hits = searchHits();
    const modelBar = state.model
      ? `<div class="selbar"><span class="lbl">${isEN() ? 'model' : 'modelo'}</span><span>${esc(state.model)}</span><button id="clear-model">limpar</button></div>`
      : '';

    return `
      ${seg}
      <div class="searchbox" role="search">
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M10 4a6 6 0 1 0 3.9 10.5l4.3 4.3 1.4-1.4-4.3-4.3A6 6 0 0 0 10 4zm0 2a4 4 0 1 1 0 8 4 4 0 0 1 0-8z"/></svg>
        <input id="q" type="search" value="${esc(state.q)}" placeholder="Título, modelo, tag..." autocomplete="off"
          spellcheck="false" enterkeyhint="search" aria-label="Buscar no catálogo" />
        <button class="q-clear ${state.q ? 'on' : ''}" id="q-clear" aria-label="Limpar busca" tabindex="${state.q ? 0 : -1}">
          <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M18.3 5.7 12 12l6.3 6.3-1.4 1.4L10.6 13.4 4.3 19.7 2.9 18.3 9.2 12 2.9 5.7l1.4-1.4L10.6 10.6l6.3-6.3z"/></svg>
        </button>
      </div>
      <div class="chips" role="group" aria-label="Categoria">${chips}</div>
      ${modelBar}
      <div class="section-head" style="margin-top:2px"><h2 id="res-title">${esc(resultTitle())}</h2><span id="res-count" aria-live="polite">${fmtNum(hits.length)}</span></div>
      <div id="results">${resultsHTML(hits)}</div>`;
  }

  function updateSearch() {
    if (state.view !== 'search' || state.tab !== 'videos') return;
    const hits = searchHits();
    const box = $('#results');
    if (!box) return;
    box.innerHTML = resultsHTML(hits);
    const count = $('#res-count');
    if (count) count.textContent = fmtNum(hits.length);
    const title = $('#res-title');
    if (title) title.textContent = resultTitle();
    const clear = $('#q-clear');
    if (clear) {
      clear.classList.toggle('on', !!state.q);
      clear.tabIndex = state.q ? 0 : -1;
    }
  }

  /* categorias em ordem alfabética */
  function viewCats() {
    const cats = (state.cats || []).slice().sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
    const rows = cats.map((c) => `
      <button class="listrow" data-cat="${esc(c.name)}" data-goto="videos">
        <span class="lr-name">${esc(c.name)}</span>
        <span class="lr-count">${fmtNum(c.n)}</span>
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" d="M9 6l6 6-6 6"/></svg>
      </button>`).join('');

    return `<div class="section-head" style="margin-top:14px"><h2>Categorias</h2><span>${cats.length}</span></div>
      <div class="list">${rows}</div>`;
  }

  /* modelos/atrizes: agrupados por letra */
  function viewModels() {
    const q = norm(state.q.trim());
    const list = state.models.filter((m) => !q || norm(m.name).includes(q));
    if (!list.length) {
      return `
        <div class="searchbox" style="margin-top:14px">
          <input id="mq" type="search" value="${esc(state.q)}" placeholder="Nome da modelo..." aria-label="Buscar modelo" autocomplete="off" spellcheck="false" />
        </div>
        <div class="empty"><b>Nenhum nome</b><p>${fmtNum(state.models.length)} modelos no catálogo.</p></div>`;
    }

    let html = '';
    let letter = '';
    for (const m of list) {
      const l = (m.name[0] || '#').toUpperCase();
      if (l !== letter) {
        letter = l;
        html += `<div class="alpha">${esc(l)}</div>`;
      }
      html += `
        <button class="listrow" data-model="${esc(m.name)}" aria-label="${esc(m.name)}, ${m.count} ${isEN() ? 'videos' : 'vídeos'}">
          <span class="lr-name">${esc(m.name)}</span>
          <span class="lr-count">${fmtNum(m.count)}</span>
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" d="M9 6l6 6-6 6"/></svg>
        </button>`;
    }

    return `
      <div class="searchbox" style="margin-top:14px">
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M10 4a6 6 0 1 0 3.9 10.5l4.3 4.3 1.4-1.4-4.3-4.3A6 6 0 0 0 10 4zm0 2a4 4 0 1 1 0 8 4 4 0 0 1 0-8z"/></svg>
        <input id="mq" type="search" value="${esc(state.q)}" placeholder="Nome da modelo..." aria-label="Buscar modelo" autocomplete="off" spellcheck="false" />
      </div>
      <div class="section-head" style="margin-top:6px"><h2>Modelos</h2><span>${fmtNum(list.length)} de ${fmtNum(state.models.length)}</span></div>
      <div class="list">${html}</div>`;
  }

  function viewList() {
    const saved = state.items.filter((it) => state.saved.has(it.id));
    if (!saved.length) {
      return `
        <div class="empty" style="padding-top:96px">
          <div class="empty-ic">
            <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path fill="currentColor" d="M11 5h9v2h-9V5zm0 6h9v2h-9v-2zm0 6h9v2h-9v-2zM4 4h4v4H4V4zm0 6h4v4H4v-4zm0 6h4v4H4v-4z"/></svg>
          </div>
          <b>Sua lista tá vazia</b>
          <p>Segura o dedo em qualquer vídeo pra salvar aqui.</p>
          <button class="btn btn-info" id="go-search" style="margin-top:20px;height:42px;padding:0 18px">Explorar catálogo</button>
        </div>`;
    }
    return `<div class="section-head" style="margin-top:14px"><h2>Minha lista</h2><span>${saved.length}</span></div>${gridHTML(saved)}`;
  }

  const initialsOf = (name) => {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[1][0]).toUpperCase();
  };

  const PROFILE_COLORS = ['#ff4438', '#ff8a5c', '#ffc857', '#6ee7a8', '#5cc8ff', '#b48cff'];

  function profileForm() {
    return `
      <div class="pedit">
        <label for="p-name">nome</label>
        <input id="p-name" type="text" maxlength="24" value="${esc(state.profile.name)}" placeholder="seu nome" autocomplete="off" />

        <label>cor</label>
        <div class="pcolors">
          ${PROFILE_COLORS.map((c) => `<button class="pcolor ${c === state.profile.color ? 'on' : ''}" data-color="${c}" style="background:${c}" aria-label="cor ${c}"></button>`).join('')}
        </div>

        <div class="pactions">
          <button class="btn btn-play" id="p-save">Salvar</button>
          <button class="btn btn-info" id="p-cancel">Cancelar</button>
        </div>
      </div>`;
  }

  function viewProfile() {
    const watched = Object.keys(state.progress).length;
    const saved = state.saved.size;
    const totalMin = Math.round(state.items.reduce((a, it) => a + (it.duration || 0), 0) / 60);

    return `
      <div class="profile-head">
        <div class="profile-av" style="background:${state.profile.color}">
          <span style="font-size:22px;font-weight:800;color:#140609">${esc(initialsOf(state.profile.name))}</span>
        </div>
        <div style="flex:1;min-width:0">
          <div class="profile-name">${esc(state.profile.name)}</div>
          <div class="profile-tag"><i class="dot-on"></i>${keyStatusText()}</div>
        </div>
        <button class="icon-btn-sq" id="edit-profile" aria-label="Editar perfil" style="flex:0 0 38px;width:38px;height:38px">
          <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><path fill="currentColor" d="M4 17.2V20h2.8L17 9.8 14.2 7 4 17.2zM19.7 7.3a1 1 0 0 0 0-1.4l-1.6-1.6a1 1 0 0 0-1.4 0l-1.3 1.3L18.4 8l1.3-.7z"/></svg>
        </button>
      </div>
      ${state.editingProfile ? profileForm() : ''}
      ${state.showKeyForm ? keyForm() : ''}
      ${state.showServerForm ? serverForm() : ''}
      <div class="stats">
        <div class="stat"><b>${fmtNum(state.items.length)}</b><span>VÍDEOS</span></div>
        <div class="stat"><b>${watched}</b><span>ASSISTIDOS</span></div>
        <div class="stat"><b>${saved}</b><span>SALVOS</span></div>
      </div>
      <div class="menu">
        <div class="menu-item lang-row">
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm6.9 9h-2.6a15 15 0 0 0-.9-4.6A8 8 0 0 1 18.9 11zM12 4.2c.7.9 1.5 2.6 1.8 5.8h-3.6c.3-3.2 1.1-4.9 1.8-5.8zM8.6 6.4A15 15 0 0 0 7.7 11H5.1a8 8 0 0 1 3.5-4.6zM5.1 13h2.6a15 15 0 0 0 .9 4.6A8 8 0 0 1 5.1 13zm4.7 0h4.4c-.3 3.2-1.1 4.9-2.2 5.8-1.1-.9-1.9-2.6-2.2-5.8zm5.6 4.6a15 15 0 0 0 .9-4.6h2.6a8 8 0 0 1-3.5 4.6z"/></svg>
          <span class="lang-label">idioma</span>
          <span class="lang-switch">
            <button class="lang-opt ${(window.BRASA_I18N?.getLang() || 'pt') === 'pt' ? 'on' : ''}" data-lang="pt">PT</button>
            <button class="lang-opt ${(window.BRASA_I18N?.getLang() || 'pt') === 'en' ? 'on' : ''}" data-lang="en">EN</button>
          </span>
        </div>
        <button class="menu-item" id="check-update">
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M12 4V1L7.5 5.5 12 10V7a5 5 0 1 1-5 5H5a7 7 0 1 0 7-7z"/></svg>
          <span style="flex:1">${isEN() ? 'Check for updates' : 'Verificar atualizações'}</span>
          <span class="ver-badge">v${APP_VERSION}</span>
        </button>
        <button class="menu-item" id="activate-key">
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M14 2a8 8 0 0 0-7.6 10.5L2 17v5h5l4.5-4.4A8 8 0 1 0 14 2zm3 6.5a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3z"/></svg>
          <span style="flex:1">${isEN() ? 'Activation key' : 'Ativar chave'}</span>
          <span class="ver-badge">${state.key && state.key.ok ? '∞' : (isEN() ? 'trial' : 'teste')}</span>
        </button>
        <button class="menu-item" id="refresh">
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M12 6V3L8 7l4 4V8a4 4 0 1 1-4 4H6a6 6 0 1 0 6-6z"/></svg>
          Rebuscar catálogo
          <svg class="chev" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M9 6l6 6-6 6"/></svg>
        </button>
        <button class="menu-item" id="clear-progress">
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M6 7h12l-1 13H7L6 7zm3-4h6l1 2h4v2H4V5h4l1-2z"/></svg>
          Limpar histórico
          <svg class="chev" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M9 6l6 6-6 6"/></svg>
        </button>
        <button class="menu-item" id="about">
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M11 7h2v2h-2V7zm0 4h2v6h-2v-6z"/><path fill="currentColor" fill-rule="evenodd" d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 2a8 8 0 1 1 0 16 8 8 0 0 1 0-16z"/></svg>
          Sobre o app
          <svg class="chev" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M9 6l6 6-6 6"/></svg>
        </button>
      </div>

      <p style="text-align:center;color:#6d6d86;font-size:10.5px;margin:26px 0 0;letter-spacing:.06em">
        ${fmtNum(state.items.length)} ${isEN() ? 'videos' : 'vídeos'} · ${fmtNum(totalMin)} ${isEN() ? 'min of catalog' : 'min de catálogo'}
      </p>`;
  }

  /* ---------------- render ---------------- */

  function render() {
    const screen = $('#screen');
    const changed = state.lastView !== state.view;
    const keepScroll = screen.scrollTop;

    const map = { home: viewHome, search: viewSearch, list: viewList, profile: viewProfile };
    screen.innerHTML = (map[state.view] || viewHome)();

    $$('.tab').forEach((t) => {
      const on = t.dataset.view === state.view;
      t.classList.toggle('active', on);
      if (on) t.setAttribute('aria-current', 'page');
      else t.removeAttribute('aria-current');
    });
    const idx = ['home', 'search', 'list', 'profile'].indexOf(state.view);
    $('#tab-indicator').style.transform = `translateX(${idx * 100}%)`;

    screen.scrollTop = changed ? 0 : keepScroll;
    if (changed) {
      screen.classList.remove('enter');
      void screen.offsetWidth;
      screen.classList.add('enter');
    }
    state.lastView = state.view;
  }

  /* ---------------- sheet ---------------- */

  let sheetDrag = null;
  let returnFocus = null;

  function openSheet(id) {
    const item = state.items.find((x) => x.id === id);
    if (!item) return;
    const saved = state.saved.has(item.id);
    const p = progOf(item);
    const pct = Math.round(p * 100);
    const thumb = thumbInfo(item);

    $('#sheet-body').innerHTML = `
      <div class="sheet-hero${thumb ? '' : ' ph'}"${thumb ? ` style="${bgStyle(thumb)}"` : ''}></div>
      <div class="sheet-in">
        <h2 class="sheet-title" id="sheet-title">${esc(item.title)}</h2>
        <div class="sheet-meta">
          <span class="pill">18</span>
          <span>${fmtDur(item.duration)}</span>
          ${timeAgo(item.date) ? `<em>•</em><span>${esc(timeAgo(item.date))}</span>` : ''}
          <em>•</em>
          <span class="match">${88 + (item.id.charCodeAt(item.id.length - 1) % 11)}% ${isEN() ? 'match' : 'relevante'}</span>
          ${pct > 0 ? `<em>•</em><span class="prog-txt">${pct}% visto</span>` : ''}
        </div>
        <div class="sheet-tags">
          ${item.genres.map((g) => `<span class="tag">${esc(g)}</span>`).join('')}
          ${item.models.map((m) => `<span class="tag">${esc(m)}</span>`).join('')}
        </div>
        <p class="sheet-desc">${esc(item.desc || 'Sem descrição.')}</p>
        <div class="sheet-actions">
          <button class="btn btn-play" data-play="${esc(item.id)}">${PLAY_ICON}${p > 0 ? 'Retomar' : 'Assistir'}</button>
          <button class="icon-btn-sq ${saved ? 'on' : ''}" data-save="${esc(item.id)}"
            aria-label="${saved ? 'Remover da minha lista' : 'Salvar na minha lista'}" aria-pressed="${saved}">
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="${saved ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8" d="M6 4h12v17l-6-4-6 4V4z"/></svg>
          </button>
        </div>
        ${pct > 0 ? `<div class="progress-line" aria-hidden="true"><i style="width:${pct}%"></i></div>` : ''}
        ${item.tags.length ? `<div class="sheet-tags">${item.tags.map((t) => `<span class="tag" style="opacity:.72">#${esc(t)}</span>`).join('')}</div>` : ''}
        ${window.BRASA_ADS?.slot('sheet') || ''}
      </div>`;

    const sheet = $('#sheet');
    if (!sheet.classList.contains('on')) returnFocus = document.activeElement;
    sheet.inert = false;
    sheet.classList.add('on');
    sheet.setAttribute('aria-hidden', 'false');
    $('#scrim').classList.add('on');
    requestAnimationFrame(() => sheet.focus({ preventScroll: true }));
  }

  function closeSheet() {
    const sheet = $('#sheet');
    if (!sheet.classList.contains('on')) return;
    sheet.classList.remove('on');
    sheet.setAttribute('aria-hidden', 'true');
    sheet.style.transform = '';
    sheet.inert = true;
    $('#scrim').classList.remove('on');
    if (returnFocus && returnFocus.isConnected) returnFocus.focus({ preventScroll: true });
    returnFocus = null;
  }

  /* ---------- chave de ativação ---------- */

  const KEY_STORE = 'brasa.key';
  const TRIAL_DAYS = 3;

  function deviceSeed() {
    let seed = '';
    try { seed = localStorage.getItem('brasa.device') || ''; } catch { /* privado */ }
    if (!seed) {
      seed = Array.from(crypto.getRandomValues(new Uint8Array(8)))
        .map((b) => b.toString(16).padStart(2, '0')).join('');
      try { localStorage.setItem('brasa.device', seed); } catch { /* privado */ }
    }
    return seed;
  }

  const trialLeft = () => {
    let first = 0;
    try { first = Number(localStorage.getItem('brasa.firstRun') || 0); } catch { /* privado */ }
    if (!first) {
      first = Date.now();
      try { localStorage.setItem('brasa.firstRun', String(first)); } catch { /* privado */ }
    }
    return 0; /* sem teste: catálogo exige chave */
  };

  const authHeaders = () => {
    let key = '';
    try { key = localStorage.getItem(KEY_STORE) || ''; } catch { /* privado */ }
    return key ? { 'x-brasa-key': key } : {};
  };

  async function loadKey() {
    let raw = '';
    try { raw = localStorage.getItem(KEY_STORE) || ''; } catch { /* privado */ }
    if (!raw) return { ok: false, daysLeft: 0, plan: null };
    try { const code = await window.BRASA_KEYS.deviceCode(deviceSeed()); return await window.BRASA_KEYS.checkKey(raw, code); } catch { return { ok: false, daysLeft: 0, plan: null }; }
  }

  async function activateKey(raw) {
    const code = await window.BRASA_KEYS.deviceCode(deviceSeed());
    const res = await window.BRASA_KEYS.checkKey(raw, code);
    if (res.ok) {
      try { localStorage.setItem(KEY_STORE, String(raw).trim().toUpperCase()); } catch { /* privado */ }
    }
    return res;
  }

  const isUnlocked = () => (state.key && state.key.ok) || trialLeft() > 0;

  function keyStatusText() {
    if (state.key && state.key.ok) {
      return isEN() ? 'unlimited access' : 'acesso ilimitado';
    }
    const t = trialLeft();
    return t > 0
      ? `${isEN() ? 'trial' : 'teste'} · ${t} ${isEN() ? 'days left' : 'dias'}`
      : (isEN() ? 'inactive · activate a key' : 'inativo · ative uma chave');
  }

  function keyForm() {
    return `
      <div class="pedit">
        <label>${isEN() ? 'device code' : 'código do aparelho'}</label>
        <div class="devcode" id="dev-code">…</div>
        <p class="hintline">${isEN() ? 'send this code to get your key' : 'envie este código para receber a chave'}</p>

        <label for="p-key">${isEN() ? 'activation key' : 'chave de ativação'}</label>
        <input id="p-key" type="text" maxlength="40" placeholder="XXXXX-XXXXX-XXXXX" autocomplete="off" spellcheck="false" />

        <div class="pactions">
          <button class="btn btn-play" id="p-activate">${isEN() ? 'Activate' : 'Ativar'}</button>
          <button class="btn btn-info" id="p-key-cancel">${isEN() ? 'Cancel' : 'Cancelar'}</button>
        </div>
      </div>`;
  }

  function serverForm() {
    return `
      <div class="pedit">
        <label>${isEN() ? 'server (PC)' : 'servidor (PC)'}</label>
        <input id="p-server" type="text" maxlength="80" placeholder="http://192.168.0.3:5179" autocomplete="off" spellcheck="false" value="${esc(SERVER())}" />
        <p class="hintline" id="p-server-msg">${isEN() ? 'same Wi-Fi · auto-detects when the IP changes' : 'mesma rede do PC · acha sozinho se o IP mudar'}</p>
        <div class="pactions">
          <button class="btn btn-play" id="p-server-save">${isEN() ? 'Connect' : 'Conectar'}</button>
          <button class="btn btn-info" id="p-server-auto">${isEN() ? 'Search' : 'Buscar'}</button>
          <button class="btn btn-info" id="p-server-cancel">${isEN() ? 'Cancel' : 'Cancelar'}</button>
        </div>
      </div>`;
  }

  function fillDeviceCode() {
    const el = document.getElementById('dev-code');
    if (!el || !window.BRASA_KEYS) return;
    window.BRASA_KEYS.deviceCode(deviceSeed()).then((code) => {
      el.textContent = code;
      el.onclick = () => {
        try { navigator.clipboard?.writeText(code); } catch { /* noop */ }
        toast(isEN() ? 'Code copied' : 'Código copiado');
      };
    });
  }

  function startApp() {
    load();
    setTimeout(() => checkUpdate(true), 2500);
    setTimeout(() => mergeLive(), 3500);
    window.BRASA_ADS?.init(() => SERVER()).then((on) => { if (on) setTimeout(() => render(), 400); });
  }

  function openGate() {
    const gate = $('#gate');
    const card = $('#gate-card');
    if (!gate || !card) return;

    const trial = trialLeft();

    card.innerHTML = `
      <div class="gate-logo">BRASA<i>.</i></div>
      <div class="gate-sub">${isEN() ? 'activate to unlock the catalog' : 'ative para liberar o catálogo'}</div>

      <div class="gate-label">${isEN() ? 'device code' : 'código do aparelho'}</div>
      <div class="gate-code" id="g-code">…</div>
      <div class="gate-hint">${isEN() ? 'tap to copy · send to the seller' : 'toque para copiar · envie para quem vende'}</div>

      <div class="gate-label">${isEN() ? 'activation key' : 'chave de ativação'}</div>
      <input id="g-key" placeholder="XXXXX-XXXXX-XXXXX" autocomplete="off" spellcheck="false" />
      <div class="gate-err" id="g-err"></div>

      <button class="btn btn-play" id="g-activate">${isEN() ? 'Activate' : 'Ativar'}</button>
      ${trial > 0 ? `<button class="gate-trial" id="g-trial">${isEN() ? `continue in trial (${trial}d)` : `continuar no teste (${trial} dias)`}</button>` : ''}
    `;

    gate.hidden = false;

    window.BRASA_KEYS.deviceCode(deviceSeed()).then((code) => {
      const el = $('#g-code');
      el.textContent = code;
      el.onclick = () => {
        try { navigator.clipboard?.writeText(code); } catch { /* noop */ }
        el.textContent = isEN() ? 'copied!' : 'copiado!';
        setTimeout(() => { el.textContent = code; }, 900);
      };
    });

    const submit = async () => {
      const raw = ($('#g-key')?.value || '').trim();
      const res = await activateKey(raw);
      if (res.ok) {
        state.key = res;
        gate.hidden = true;
        render();
        toast(isEN() ? 'Activated' : 'Ativado');
        startApp();
      } else {
        $('#g-err').textContent = res.reason === 'outro aparelho'
          ? (isEN() ? 'key belongs to another device' : 'chave de outro aparelho')
          : (isEN() ? 'invalid key' : 'chave inválida');
      }
    };

    $('#g-activate').onclick = submit;
    $('#g-key').addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    $('#g-trial') && ($('#g-trial').onclick = () => { gate.hidden = true; });
  }

  /* ---------------- player ---------------- */

  const P = {
    item: null, hls: null, playing: false, t: 0, total: 0,
    hideTimer: null, saveTimer: 0, loadTimer: null, resumeTimer: null,
    dragging: false, lastTap: 0, lastTapX: 0, errShown: false,
  };

  let hudTimer, flashTimer;

  function setLoading(on) {
    const el = $('#p-load');
    const player = $('#player');
    clearTimeout(P.loadTimer);
    if (on) {
      P.loadTimer = setTimeout(() => {
        player.classList.add('loading');
        el.classList.add('on');
      }, 180);
    } else {
      player.classList.remove('loading');
      el.classList.remove('on');
    }
  }

  /* erro irrecuperável: sai do "carregando" e dá saída pro usuário */
  function showPlayerError(detail) {
    if (document.getElementById('p-error')) return;
    setLoading(false);
    try { pause(); } catch (e) { /* noop */ }

    const box = document.createElement('div');
    box.id = 'p-error';
    box.innerHTML = `
      <b>Não consegui carregar</b>
      <span>${esc(detail || 'stream indisponível')}</span>
      <div class="acts">
        <button type="button" id="p-error-retry">Tentar de novo</button>
        <button type="button" id="p-error-close">Fechar</button>
      </div>`;
    $('#p-stage').appendChild(box);

    box.querySelector('#p-error-close').onclick = closePlayer;
    box.querySelector('#p-error-retry').onclick = () => {
      const id = P.item && P.item.id;
      closePlayer();
      if (id) setTimeout(() => openPlayer(id), 240);
    };
  }

  async function runPreroll(pre) {
    const video = $('#p-video');
    const bar = $('#p-ad');
    const label = $('#p-ad-label');
    const time = $('#p-ad-time');
    const skip = $('#p-ad-skip');

    if (!pre || !pre.url || !bar) return;

    bar.hidden = false;
    label.textContent = isEN() ? 'ad' : 'anúncio';
    skip.hidden = true;
    skip.textContent = isEN() ? 'skip' : 'pular';
    time.textContent = '0s';

    let sec = 0;
    const counter = setInterval(() => {
      sec += 1;
      time.textContent = `${sec}s`;
      if (sec >= (pre.skipAfter || 5) && skip.hidden) skip.hidden = false;
    }, 1000);

    video.src = pre.url;
    video.play().catch(() => {});

    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearInterval(counter);
        clearTimeout(guard);
        bar.hidden = true;
        skip.hidden = true;
        video.onended = null;
        video.onerror = null;
        skip.onclick = null;
        video.pause();
        video.removeAttribute('src');
        resolve();
      };

      const guard = setTimeout(finish, 25000);
      video.onended = finish;
      video.onerror = finish;
      skip.onclick = finish;
    });
  }

  async function openPlayer(id) {
    if (!isUnlocked()) {
      toast(isEN() ? 'Activate a key to play' : 'Ative uma chave para assistir');
      state.view = 'profile';
      state.showKeyForm = true;
      render();
      return;
    }
    const item = state.items.find((x) => x.id === id);
    if (!item) return;

    closeSheet();
    P.item = item;
    P.errShown = false;
    P.netRetries = 0;
    P.mediaRetries = 0;
    document.getElementById('p-error')?.remove();
    P.total = item.duration || 0;
    P.playing = false;
    P.lastTap = 0;

    const start = item.duration ? progOf(item) * item.duration : 0;
    const el = $('#player');
    if (el.classList.contains('cinema')) setCinema(false);
    el.inert = false;
    el.classList.add('on');
    el.classList.remove('hideui', 'fs', 'loading');
    el.setAttribute('aria-hidden', 'false');

    const thumb = thumbInfo(item);
    artBoxStyle($('#p-art'), thumb);
    $('#p-title').textContent = item.title;
    $('#p-tag').textContent = (item.primary || item.source || '').toUpperCase();

    const resume = $('#p-resume');
    if (start > 1) {
      resume.innerHTML = `Retomando de <b>${clock(start)}</b>`;
      resume.classList.add('on');
      clearTimeout(P.resumeTimer);
      P.resumeTimer = setTimeout(() => resume.classList.remove('on'), 3200);
    } else {
      resume.classList.remove('on');
    }

    const video = $('#p-video');
    video.classList.add('on');
    video.volume = 1;
    video.muted = false;

    await findLocalProxy();
    const src = item.play || (item.streamId ? `/hls/${item.streamId}/playlist.m3u8` : '');
    const full = /^https?:/i.test(src) ? src : (MEDIA_BASE() + src);
    const isHls = /\.m3u8(\?|$)/.test(full);

    video.pause();
    if (P.hls) { P.hls.destroy(); P.hls = null; }
    video.removeAttribute('src');
    video.load();

    if (!src) {
      setLoading(false);
      toast('Sem fonte de vídeo');
      return;
    }

    const applyStart = () => {
      if (start > 1 && Math.abs((video.currentTime || 0) - start) > 2) {
        try { video.currentTime = start; } catch { /* metadados ainda não prontos */ }
      }
    };
    video.addEventListener('loadedmetadata', applyStart, { once: true });
    video.addEventListener('canplay', applyStart, { once: true });

    setLoading(true);
    $('#p-now').textContent = clock(start);
    $('#p-len').textContent = fmtDur(P.total);
    $('#p-done').style.width = P.total && start ? `${Math.min(100, (start / P.total) * 100)}%` : '0%';
    $('#p-buf').style.width = '0%';

    if (isHls && window.Hls && Hls.isSupported()) {
      /* preroll antes do conteúdo (se ligado no ads.json) */
      if (window.BRASA_ADS?.isOn?.()) {
        const pre = await window.BRASA_ADS.preroll();
        if (pre) await runPreroll(pre);
      }
      P.hls = new Hls({
        maxBufferLength: 24,
        maxMaxBufferLength: 40,
        enableWorker: true,
        capLevelToPlayerSize: true,
      });
      P.hls.loadSource(full);
      P.hls.attachMedia(video);
      P.hls.on(Hls.Events.MANIFEST_PARSED, applyStart);
      P.hls.on(Hls.Events.ERROR, (_e, data) => {
        if (!data.fatal) return;

        const details = String(data.details || '');
        const manifestFailed = /manifest/i.test(details);

        /* manifesto (playlist.m3u8) não carrega: retry não resolve, precisa sair */
        if (manifestFailed) {
          setLoading(false);
          showPlayerError(/timeout/i.test(details) ? 'servidor sem resposta' : 'stream não encontrado');
          return;
        }

        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && P.netRetries < 2) {
          P.netRetries += 1;
          P.hls.startLoad();
          return;
        }
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && P.mediaRetries < 2) {
          P.mediaRetries += 1;
          P.hls.recoverMediaError();
          return;
        }

        setLoading(false);
        showPlayerError(data.type === Hls.ErrorTypes.NETWORK_ERROR ? 'sem resposta do servidor' : 'falha na mídia');
      });
    } else {
      /* hostinger (vazounudes) bloqueia quando manda referer */
      video.referrerPolicy = item.source === 'vazounudes' || item.noReferer ? 'no-referrer' : 'strict-origin-when-cross-origin';
      video.src = full;
      video.addEventListener('loadedmetadata', () => {
        if (isFinite(video.duration) && video.duration > 0) {
          P.total = video.duration;
          $('#p-len').textContent = fmtDur(video.duration);
        }
      }, { once: true });
    }

    updateSeek();
    play();
    armHide();
    syncVolume();
    el.focus({ preventScroll: true });

    /* vigia: se nada tocar em 12s, sai do "carregando" */
    clearTimeout(P.watchdog);
    P.watchdog = setTimeout(() => {
      const v = $('#p-video');
      if (document.getElementById('p-error')) return;
      if (v.readyState < 2 && !(v.currentTime > 0.3)) {
        setLoading(false);
        showPlayerError('demorou demais pra responder');
      }
    }, 12000);
  }

  function closePlayer() {
    const el = $('#player');
    if (!el.classList.contains('on')) return;
    pause();
    saveProgress();
    clearTimeout(P.resumeTimer);
    clearTimeout(P.watchdog);
    $('#p-resume').classList.remove('on');
    setLoading(false);

    if (el.classList.contains('cinema')) setCinema(false);

    el.classList.remove('on', 'hideui', 'fs', 'loading');
    document.getElementById('p-error')?.remove();
    el.setAttribute('aria-hidden', 'true');
    el.inert = true;

    if (document.fullscreenElement) {
      try { document.exitFullscreen?.(); } catch { /* sem suporte */ }
    }

    if (P.hls) { P.hls.destroy(); P.hls = null; }
    const v = $('#p-video');
    v.pause();
    v.removeAttribute('src');
    v.load();

    clearTimeout(P.hideTimer);
    setTimeout(() => { if (!el.classList.contains('on')) v.classList.remove('on'); }, 350);
    if (state.view === 'home') render();
  }

  function play() {
    const v = $('#p-video');
    if (!v) return;
    $('#player').classList.add('playing');
    $('#p-bigplay').inert = true;
    setPlayIcon(true);
    v.play().then(() => {
      P.playing = true;
    }).catch(() => {
      P.playing = false;
      $('#player').classList.remove('playing');
      $('#p-bigplay').inert = false;
      setPlayIcon(false);
      setLoading(false);
      showUI();
    });
  }

  function pause() {
    P.playing = false;
    $('#player').classList.remove('playing');
    $('#p-bigplay').inert = false;
    setPlayIcon(false);
    $('#p-video').pause();
    showUI();
  }

  const toggle = () => (P.playing ? pause() : play());

  function setPlayIcon(isPlaying) {
    const d = isPlaying
      ? '<path fill="currentColor" d="M7 5h4v14H7zM13 5h4v14h-4z"/>'
      : '<path fill="currentColor" d="M8 5v14l11-7z"/>';
    $('#p-play').innerHTML = `<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true">${d}</svg>`;
    $('#p-bigplay').innerHTML = `<svg viewBox="0 0 24 24" width="40" height="40" aria-hidden="true">${d}</svg>`;
    $('#p-play').setAttribute('aria-label', isPlaying ? 'Pausar' : 'Reproduzir');
  }

  function bufferedEnd(v, t) {
    const b = v.buffered;
    for (let i = 0; i < b.length; i++) {
      if (b.start(i) <= t + 0.4 && b.end(i) >= t) return b.end(i);
    }
    return b.length ? b.end(b.length - 1) : 0;
  }

  function updateSeek() {
    const v = $('#p-video');
    const dur = isFinite(v.duration) && v.duration > 0 ? v.duration : P.total;
    if (dur) P.total = dur;
    const cur = v.currentTime || 0;
    P.t = cur;
    const pct = dur ? Math.min(100, (cur / dur) * 100) : 0;
    const bufPct = dur ? Math.min(100, (bufferedEnd(v, cur) / dur) * 100) : 0;
    $('#p-done').style.width = pct + '%';
    $('#p-buf').style.width = Math.max(pct, bufPct) + '%';
    $('#p-now').textContent = clock(cur);
    $('#p-len').textContent = fmtDur(dur);
    const bar = $('#p-seek');
    bar.setAttribute('aria-valuenow', String(Math.round(pct)));
    bar.setAttribute('aria-valuetext', `${clock(cur)} de ${dur ? clock(dur) : '--:--'}`);
  }

  function seekTo(seconds) {
    const v = $('#p-video');
    const dur = isFinite(v.duration) && v.duration > 0 ? v.duration : P.total;
    if (!dur) return;
    try { v.currentTime = Math.max(0, Math.min(dur - 0.4, seconds)); } catch { /* sem metadados */ }
    updateSeek();
  }

  const ARROW_BACK = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M11 6 5 12l6 6v-4.2h3a4.2 4.2 0 0 1 0 8.4h-2v2h2a6.2 6.2 0 0 0 0-12.4h-3V6z"/></svg>';
  const ARROW_FWD = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="m13 6 6 6-6 6v-4.2h-3a4.2 4.2 0 0 0 0 8.4h2v2h-2a6.2 6.2 0 0 1 0-12.4h3V6z"/></svg>';

  function hud(side, main, sub) {
    const el = $('#p-hud');
    el.innerHTML = `${side === 'left' ? ARROW_BACK : ARROW_FWD}<b>${esc(main)}</b><span>${esc(sub)}</span>`;
    el.className = `p-hud ${side} on`;
    clearTimeout(hudTimer);
    hudTimer = setTimeout(() => el.classList.remove('on'), 720);
  }

  function flash(side) {
    const el = side === 'left' ? $('#p-flash-l') : $('#p-flash-r');
    el.classList.add('on');
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => el.classList.remove('on'), 260);
  }

  function skip(delta) {
    const v = $('#p-video');
    if (!P.item) return;
    const from = isFinite(v.currentTime) && v.currentTime > 0 ? v.currentTime : P.t;
    const target = Math.max(0, from + delta);
    seekTo(target);
    hud(delta > 0 ? 'right' : 'left', `${delta > 0 ? '+' : ''}${delta}s`, clock(target));
    flash(delta > 0 ? 'right' : 'left');
    armHide();
  }

  function saveProgress() {
    if (!P.item || !P.total) return;
    const v = $('#p-video');
    const pct = (v.currentTime || 0) / (P.total || 1);
    if (pct > 0.02 && pct < 0.96) state.progress[P.item.id] = pct;
    else if (pct >= 0.96) delete state.progress[P.item.id];
    writeJSON(LS_PROG, state.progress);
  }

  function showUI() {
    $('#player').classList.remove('hideui');
    setInert(false);
    armHide();
  }

  function armHide() {
    const el = $('#player');
    el.classList.remove('hideui');
    setInert(false);
    clearTimeout(P.hideTimer);
    P.hideTimer = setTimeout(() => {
      if (!P.playing || !el.classList.contains('on')) return;
      el.classList.add('hideui');
      setInert(true);
    }, 3000);
  }

  function setInert(on) {
    ['#p-controls', '#p-top', '#p-back'].forEach((sel) => {
      const node = $(sel);
      if (node) node.inert = on;
    });
  }

  function syncVolume() {
    const v = $('#p-video');
    const pct = v.muted ? 0 : Math.round((v.volume ?? 1) * 100);
    $('#p-volfill').style.width = pct + '%';
    $('#p-vol').setAttribute('aria-valuenow', String(pct));
    const mute = $('#p-mute');
    mute.setAttribute('aria-pressed', v.muted ? 'true' : 'false');
    mute.setAttribute('aria-label', v.muted ? 'Ativar som' : 'Silenciar');
    mute.innerHTML = v.muted
      ? '<svg viewBox="0 0 24 24" width="21" height="21" aria-hidden="true"><path fill="currentColor" d="M4 9v6h4l5 4V5L8 9H4zm11.5.9 1.4-1.4 2.6 2.6 2.6-2.6 1.4 1.4-2.6 2.6 2.6 2.6-1.4 1.4-2.6-2.6-2.6 2.6-1.4-1.4 2.6-2.6-2.6-2.6z"/></svg>'
      : '<svg viewBox="0 0 24 24" width="21" height="21" aria-hidden="true"><path fill="currentColor" d="M4 9v6h4l5 4V5L8 9H4zm11.5 3a3.5 3.5 0 0 0-2-3.2v6.4a3.5 3.5 0 0 0 2-3.2zm-2-7.7v2.1a6 6 0 0 1 0 11.2v2.1a8 8 0 0 0 0-15.4z"/></svg>';
  }

  function setVolumeFromX(x) {
    const v = $('#p-video');
    const bar = $('#p-vol');
    const r = bar.getBoundingClientRect();
    const vol = Math.max(0, Math.min(1, (x - r.left) / r.width));
    v.volume = vol;
    v.muted = vol === 0;
    syncVolume();
  }

  async function toggleFullscreen() {
    const stage = $('#p-stage');
    const player = $('#player');
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
        return;
      }
      if (player.classList.contains('cinema')) {
        setCinema(false);
        return;
      }
      if (stage.requestFullscreen) {
        await stage.requestFullscreen({ navigationUI: 'hide' });
        try { await screen.orientation?.lock?.('landscape'); } catch { /* sem lock no desktop */ }
        return;
      }
    } catch { /* navegador negou: cai no modo cinema */ }
    setCinema(true);
  }

  /* fallback de tela cheia quando a Fullscreen API é negada:
     expande o player pra janela inteira e solta a moldura do celular */
  function setCinema(on) {
    const player = $('#player');
    const device = $('#device');
    player.classList.toggle('cinema', on);
    if (on) {
      device.style.transform = 'none';
    } else {
      device.style.transform = '';
      fitDevice();
    }
    syncFs();
  }

  function syncFs() {
    const player = $('#player');
    const on = document.fullscreenElement === $('#p-stage') || player.classList.contains('cinema');
    player.classList.toggle('fs', on);
    const btn = $('#p-fs');
    btn.innerHTML = on ? FS_COMPRESS : FS_EXPAND;
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.setAttribute('aria-label', on ? 'Sair da tela cheia' : 'Tela cheia');
    btn.classList.toggle('on', on);
  }

  /* ---------------- gestos do player ---------------- */

  let touch = null;

  function bindGestures() {
    const stage = $('#p-stage');
    const player = $('#player');

    stage.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.p-seek') || e.target.closest('.p-controls') ||
          e.target.closest('.p-back') || e.target.closest('.p-bigplay')) return;
      touch = { x: e.clientX, y: e.clientY, t: Date.now(), moved: false };
    });

    stage.addEventListener('pointermove', (e) => {
      if (!touch) return;
      const dx = e.clientX - touch.x;
      const dy = e.clientY - touch.y;
      if (Math.abs(dx) > 8 || Math.abs(dy) > 8) touch.moved = true;
      if (dy > 60 && Math.abs(dy) > Math.abs(dx) * 1.6) {
        player.classList.add('dragging');
        player.style.transform = `translateY(${Math.min(300, dy)}px)`;
        player.style.opacity = String(Math.max(0.4, 1 - dy / 400));
      }
    });

    const endTouch = (e) => {
      const dy = touch ? e.clientY - touch.y : 0;
      player.classList.remove('dragging');
      player.style.transform = '';
      player.style.opacity = '';

      if (!touch) return;
      if (dy > 110) { touch = null; closePlayer(); return; }

      if (!touch.moved && Date.now() - touch.t < 260) {
        const rect = stage.getBoundingClientRect();
        const relX = (e.clientX - rect.left) / rect.width;
        const now = Date.now();
        if (P.lastTap && now - P.lastTap < 320 && Math.abs(e.clientX - P.lastTapX) < 48) {
          if (relX < 0.42) skip(-10);
          else if (relX > 0.58) skip(10);
          P.lastTap = 0;
          armHide();
        } else {
          P.lastTap = now;
          P.lastTapX = e.clientX;
          setTimeout(() => {
            if (P.lastTap !== now) return;
            if (player.classList.contains('hideui')) showUI();
            else {
              player.classList.add('hideui');
              setInert(true);
            }
          }, 200);
        }
      }
      touch = null;
    };

    stage.addEventListener('pointerup', endTouch);
    stage.addEventListener('pointercancel', () => {
      touch = null;
      player.classList.remove('dragging');
      player.style.transform = '';
      player.style.opacity = '';
    });

    // seek arrastável
    const bar = $('#p-seek');
    const posToTime = (clientX) => {
      const r = bar.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
      return ratio * (P.total || 0);
    };
    bar.addEventListener('pointerdown', (e) => {
      P.dragging = true;
      bar.setPointerCapture(e.pointerId);
      seekTo(posToTime(e.clientX));
      showUI();
    });
    bar.addEventListener('pointermove', (e) => { if (P.dragging) seekTo(posToTime(e.clientX)); });
    const endSeek = () => { P.dragging = false; };
    bar.addEventListener('pointerup', endSeek);
    bar.addEventListener('pointercancel', endSeek);

    // volume arrastável
    const vol = $('#p-vol');
    let volDrag = false;
    vol.addEventListener('pointerdown', (e) => {
      volDrag = true;
      vol.setPointerCapture(e.pointerId);
      setVolumeFromX(e.clientX);
      showUI();
    });
    vol.addEventListener('pointermove', (e) => { if (volDrag) setVolumeFromX(e.clientX); });
    vol.addEventListener('pointerup', () => { volDrag = false; });
    vol.addEventListener('pointercancel', () => { volDrag = false; });

    $('#p-back').onclick = closePlayer;
    $('#p-play').onclick = () => { toggle(); showUI(); };
    $('#p-bigplay').onclick = () => { play(); showUI(); };
    $('#p-minus20').onclick = () => skip(-20);
    $('#p-minus10').onclick = () => skip(-10);
    $('#p-plus10').onclick = () => skip(10);
    $('#p-plus20').onclick = () => skip(20);
    $('#p-fs').onclick = toggleFullscreen;
    $('#p-info').onclick = () => {
      const id = P.item?.id;
      closePlayer();
      if (id) setTimeout(() => openSheet(id), 280);
    };
    $('#p-mute').onclick = () => {
      const v = $('#p-video');
      if (v.muted) { v.muted = false; if (!v.volume) v.volume = 0.8; }
      else v.muted = true;
      syncVolume();
      showUI();
    };

    const v = $('#p-video');
    v.addEventListener('timeupdate', () => {
      updateSeek();
      if (Date.now() - P.saveTimer > 2000) { P.saveTimer = Date.now(); saveProgress(); }
    });
    v.addEventListener('play', () => { P.playing = true; player.classList.add('playing'); setPlayIcon(true); });
    v.addEventListener('pause', () => { P.playing = false; player.classList.remove('playing'); setPlayIcon(false); });
    v.addEventListener('waiting', () => setLoading(true));
    v.addEventListener('stalled', () => setLoading(true));
    v.addEventListener('playing', () => { clearTimeout(P.watchdog); setLoading(false); });
    v.addEventListener('canplay', () => setLoading(false));
    v.addEventListener('seeked', () => setLoading(false));
    v.addEventListener('error', () => {
      setLoading(false);
      // removeAttribute('src') + load() dispara erro vazio em alguns navegadores
      if (!v.getAttribute('src') && !P.hls) return;
      if (!P.errShown) {
        P.errShown = true;
        showPlayerError('formato ou rede indisponível');
      }
    });
    v.addEventListener('ended', () => {
      const id = P.item?.id;
      if (id) delete state.progress[id];
      writeJSON(LS_PROG, state.progress);
      closePlayer();
    });

    document.addEventListener('fullscreenchange', syncFs);
  }

  /* ---------- atualização ---------- */

  const APP_VERSION = (() => {
    const meta = document.querySelector('meta[name="app-version"]');
    return (meta && meta.content) || '1.0.0';
  })();

  const cmpVersion = (a, b) => {
    const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
    const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const x = pa[i] || 0;
      const y = pb[i] || 0;
      if (x !== y) return x > y ? 1 : -1;
    }
    return 0;
  };

  let lastUpdate = null;

  const UPDATE_URLS = [
    'https://raw.githubusercontent.com/thalesjoanderson1-rgb/BRASA/main/data/version.json',
    'data/version.json',
  ];

  async function checkUpdate(silent) {
    let info = null;

    for (const candidate of UPDATE_URLS) {
      try {
        const target = /^https?:/i.test(candidate) ? candidate : url(candidate);
        const r = await fetch(target + (target.includes('?') ? '&' : '?') + 't=' + Date.now(), { cache: 'no-store' });
        if (!r.ok) continue;
        info = JSON.parse((await r.text()).replace(/^\uFEFF/, ''));
        if (info && info.version) break;
      } catch { /* tenta o próximo */ }
    }

    if (!info || !info.version) {
      if (!silent) toast(isEN() ? 'Could not check for updates' : 'Não consegui verificar atualizações');
      return;
    }

    lastUpdate = info;
    const newer = cmpVersion(info.version, APP_VERSION) > 0;
    const skipped = readText('brasa.skipUpdate') === info.version;

    if (newer) {
      const bar = $('#update-bar');
      $('#ub-txt').innerHTML = isEN()
        ? `<b>Update available</b> · ${esc(info.version)}`
        : `<b>Atualização disponível</b> · ${esc(info.version)}`;
      $('#ub-go').textContent = isEN() ? 'Update' : 'Atualizar';
      bar.hidden = skipped;
      if (!silent) toast(isEN() ? `Version ${info.version} available` : `Versão ${info.version} disponível`);
    } else {
      $('#update-bar').hidden = true;
      if (!silent) toast(isEN() ? 'You are up to date' : 'Você está na versão mais recente');
    }
  }

  function openUpdate() {
    if (!lastUpdate) return;
    const target = lastUpdate.apk || lastUpdate.url;
    if (!target) { toast(isEN() ? 'No download link' : 'Sem link de download'); return; }
    /* APK direto: o DownloadListener nativo baixa e abre o instalador */
    if (/\.apk($|\?)/i.test(target)) { location.href = target; return; }
    try { window.open(target, '_system'); } catch { location.href = target; }
  }



  function setView(view) {
    state.view = view;
    state.searchLimit = 60;
    render();
    startHero();
  }

  function toggleSave(id) {
    if (!id) return;
    if (state.saved.has(id)) { state.saved.delete(id); toast('Removido da lista'); }
    else { state.saved.add(id); toast('Salvo na lista'); }
    writeJSON(LS_SAVED, [...state.saved]);
    navigator.vibrate?.(16);
  }

  let longPressed = false;

  function bindNav() {
    $('#tabbar').addEventListener('click', (e) => {
      const tab = e.target.closest('.tab');
      if (!tab) return;
      setView(tab.dataset.view);
    });

    $('#btn-search-top').onclick = () => {
      if (state.view === 'search' && state.tab === 'videos') {
        $('#q')?.focus();
        return;
      }
      state.tab = 'videos';
      setView('search');
      setTimeout(() => $('#q')?.focus(), 140);
    };

    const profileBtn = $('#btn-profile');
    if (profileBtn) profileBtn.onclick = () => setView('profile');

    $('#btn-random').onclick = () => {
      if (!state.items.length) { toast('Catálogo ainda carregando'); return; }
      openPlayer(state.items[Math.floor(Math.random() * state.items.length)].id);
    };

    $('#screen').addEventListener('click', (e) => {
      if (longPressed) { longPressed = false; return; }

      if (e.target.closest('#more')) {
        state.searchLimit = (state.searchLimit || 60) + 60;
        updateSearch();
        return;
      }

      const tabBtn = e.target.closest('[data-tab]');
      if (tabBtn) {
        state.tab = tabBtn.dataset.tab;
        state.searchLimit = 60;
        render();
        return;
      }

      const modelBtn = e.target.closest('[data-model]');
      if (modelBtn) {
        state.model = modelBtn.dataset.model;
        state.tab = 'videos';
        state.cat = 'all';
        state.q = '';
        state.src = 'all';
        state.searchLimit = 60;
        if (state.view === 'search') render();
        else setView('search');
        return;
      }

      if (e.target.closest('#clear-model')) {
        state.model = null;
        render();
        return;
      }

      const cat = e.target.closest('[data-cat]');
      if (cat) {
        state.cat = cat.dataset.cat;
        if (e.target.closest('.sugg')) state.q = '';
        if (cat.dataset.goto === 'videos') {
          state.tab = 'videos';
          state.q = '';
          state.model = null;
        }
        state.searchLimit = 60;
        render();
        return;
      }

      const heroDot = e.target.closest('[data-hero]');
      if (heroDot) {
        state.heroIndex = Number(heroDot.dataset.hero);
        renderHeroSwap();
        startHero();
        return;
      }

      const info = e.target.closest('[data-info]');
      if (info) { openSheet(info.dataset.info); return; }

      const playBtn = e.target.closest('[data-play]');
      if (playBtn) {
        const id = playBtn.dataset.play;
        closeSheet();
        setTimeout(() => openPlayer(id), 160);
        return;
      }

      const saveBtn = e.target.closest('[data-save]');
      if (saveBtn) {
        toggleSave(saveBtn.dataset.save);
        openSheet(saveBtn.dataset.save);
        return;
      }

      if (e.target.closest('#q-clear')) {
        state.q = '';
        const input = $('#q');
        if (input) { input.value = ''; input.focus(); }
        updateSearch();
        return;
      }

      if (e.target.closest('#clear-filters')) {
        state.q = '';
        state.model = null;
        state.cat = 'all';
        state.src = 'all';
        state.searchLimit = 60;
        render();
        setTimeout(() => $('#q')?.focus(), 80);
        return;
      }

      if (e.target.closest('#go-search')) {
        state.tab = 'videos';
        setView('search');
        return;
      }

      if (e.target.closest('#edit-profile')) {
        state.profileBackup = { ...state.profile };
        state.editingProfile = true;
        render();
        setTimeout(() => $('#p-name')?.focus(), 120);
        return;
      }

      const colorBtn = e.target.closest('.pcolor');
      if (colorBtn) {
        state.profile.color = colorBtn.dataset.color;
        colorBtn.parentElement.querySelectorAll('.pcolor').forEach((b) => b.classList.toggle('on', b === colorBtn));
        const av = $('.profile-av');
        if (av) av.style.background = colorBtn.dataset.color;
        return;
      }

      if (e.target.closest('#p-save')) {
        const value = ($('#p-name')?.value || '').trim().slice(0, 24);
        if (value) state.profile.name = value;
        writeJSON('brasa.profile', state.profile);
        state.editingProfile = false;
        render();
        toast('Perfil atualizado');
        return;
      }

      if (e.target.closest('#p-cancel')) {
        if (state.profileBackup) state.profile = { ...state.profileBackup };
        state.editingProfile = false;
        render();
        return;
      }

      const langBtn = e.target.closest('[data-lang]');
      if (langBtn) {
        const next = langBtn.dataset.lang;
        const current = window.BRASA_I18N?.getLang() || 'pt';
        if (next !== current) {
          window.BRASA_I18N?.setLang(next);
          setTimeout(() => location.reload(), 60);
        }
        return;
      }

      if (e.target.closest('#server-cfg')) {
        state.showServerForm = true;
        state.showKeyForm = false;
        state.editingProfile = false;
        render();
        setTimeout(() => $('#p-server')?.focus(), 120);
        return;
      }

      if (e.target.closest('#p-server-cancel')) {
        state.showServerForm = false;
        render();
        return;
      }

      if (e.target.closest('#p-server-save')) {
        const raw = normServer($('#p-server')?.value);
        const msg = $('#p-server-msg');
        if (!raw) { if (msg) msg.textContent = isEN() ? 'type the address' : 'digite o endereço'; return; }
        if (msg) msg.textContent = isEN() ? 'testing…' : 'testando…';
        const base = raw.includes('://') ? raw : `http://${raw}`;
        pingServer(base, 3000).then((ok) => {
          if (!ok) { if (msg) msg.textContent = isEN() ? 'no answer at that address' : 'sem resposta nesse endereço'; return; }
          rememberServer(base);
          serverReady = Promise.resolve(base);
          state.showServerForm = false;
          render();
          toast(isEN() ? 'Server connected' : 'Servidor conectado');
          load(true);
        });
        return;
      }

      if (e.target.closest('#p-server-auto')) {
        const msg = $('#p-server-msg');
        if (msg) msg.textContent = isEN() ? 'searching…' : 'procurando…';
        resolveServer(true).then((base) => {
          if (!base) { if (msg) msg.textContent = isEN() ? 'PC not found on this network' : 'PC não encontrado nesta rede'; return; }
          state.showServerForm = false;
          render();
          toast(isEN() ? 'Found' : 'Encontrado');
          load(true);
        });
        return;
      }

      if (e.target.closest('#activate-key')) {
        state.showKeyForm = true;
        state.editingProfile = false;
        render();
        setTimeout(() => { fillDeviceCode(); $('#p-key')?.focus(); }, 120);
        return;
      }

      if (e.target.closest('#p-key-cancel')) {
        state.showKeyForm = false;
        render();
        return;
      }

      if (e.target.closest('#p-activate')) {
        const raw = ($('#p-key')?.value || '').trim();
        activateKey(raw).then((res) => {
          if (res.ok) {
            state.key = res;
            state.showKeyForm = false;
            render();
            toast(isEN() ? `Activated · ${res.plan}` : `Ativado · ${res.plan}`);
          } else {
            toast(isEN() ? 'Invalid key' : 'Chave inválida');
          }
        });
        return;
      }

      if (e.target.closest('#check-update')) { checkUpdate(false); return; }

      if (e.target.closest('#refresh')) {
        (async () => {
          try { const live = await window.BRASA_LIVE?.sync(true); if (Array.isArray(live)) toast(isEN() ? 'Checking new videos…' : 'Buscando vídeos novos…'); } catch { /* segue */ }
          await load(true);
        })();
        return;
      }

      if (e.target.closest('#retry')) { load(true); return; }

      if (e.target.closest('#clear-progress')) {
        state.progress = {};
        writeJSON(LS_PROG, {});
        toast('Histórico limpo');
        render();
        return;
      }

      if (e.target.closest('#about')) { toast('BRASA 1.0 · catálogo local'); return; }

      const card = e.target.closest('.card');
      if (card) openSheet(card.dataset.id);
    });

    $('#screen').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        const card = e.target.closest('.card');
        if (card) {
          e.preventDefault();
          openSheet(card.dataset.id);
        }
      }
    });

    $('#screen').addEventListener('input', (e) => {
      if (e.isComposing) return;

      if (e.target.id === 'q') {
        state.q = e.target.value;
        state.searchLimit = 60;
        const clear = $('#q-clear');
        if (clear) {
          clear.classList.toggle('on', !!state.q);
          clear.tabIndex = state.q ? 0 : -1;
        }
        clearTimeout(state.searchTimer);
        state.searchTimer = setTimeout(updateSearch, 200);
        return;
      }

      if (e.target.id === 'mq') {
        state.q = e.target.value;
        clearTimeout(state.searchTimer);
        state.searchTimer = setTimeout(() => {
          render();
          const input = $('#mq');
          if (input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
        }, 200);
      }
    });

    $('#screen').addEventListener('keydown', (e) => {
      if (e.target.id !== 'q') return;
      if (e.key === 'Enter') {
        clearTimeout(state.searchTimer);
        state.q = e.target.value;
        updateSearch();
      }
    });

    $('#scrim').onclick = closeSheet;
    $('#sheet-grab').onclick = closeSheet;
    $('#sheet-close').onclick = closeSheet;

    // arrastar a sheet pelo grab
    const sheet = $('#sheet');
    const grab = $('#sheet-grab');
    grab.addEventListener('pointerdown', (e) => {
      sheetDrag = { y: e.clientY, dy: 0 };
      sheet.classList.add('drag');
      grab.setPointerCapture(e.pointerId);
    });
    grab.addEventListener('pointermove', (e) => {
      if (!sheetDrag) return;
      sheetDrag.dy = Math.max(0, Math.min(360, e.clientY - sheetDrag.y));
      sheet.style.transform = `translateY(${sheetDrag.dy}px)`;
    });
    const endSheetDrag = () => {
      if (!sheetDrag) return;
      const dy = sheetDrag.dy;
      sheetDrag = null;
      sheet.classList.remove('drag');
      sheet.style.transform = '';
      if (dy > 90) closeSheet();
    };
    grab.addEventListener('pointerup', endSheetDrag);
    grab.addEventListener('pointercancel', endSheetDrag);

    // ações dentro da sheet (fora do #screen)
    $('#sheet').addEventListener('keydown', (e) => {
      if (e.key !== 'Tab') return;
      const nodes = [...$('#sheet').querySelectorAll('button, a[href], input, [tabindex="0"]')]
        .filter((n) => !n.disabled && !n.inert);
      if (!nodes.length) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });

    $('#sheet').addEventListener('click', (e) => {
      const save = e.target.closest('[data-save]');
      if (save) {
        toggleSave(save.dataset.save);
        openSheet(save.dataset.save);
        return;
      }

      const playBtn = e.target.closest('[data-play]');
      if (playBtn) {
        const id = playBtn.dataset.play;
        closeSheet();
        setTimeout(() => openPlayer(id), 160);
      }
    });

    // long press salva
    let press = null;
    $('#screen').addEventListener('contextmenu', (e) => {
      if (e.target.closest('.card')) e.preventDefault();
    });
    $('#screen').addEventListener('pointerdown', (e) => {
      const card = e.target.closest('.card');
      if (!card || e.pointerType === 'mouse' && e.button !== 0) return;
      press = { x: e.clientX, y: e.clientY, timer: null };
      press.timer = setTimeout(() => {
        longPressed = true;
        toggleSave(card.dataset.id);
        press = null;
        setTimeout(() => { longPressed = false; }, 400);
      }, 520);
    });
    ['pointerup', 'pointercancel'].forEach((ev) =>
      $('#screen').addEventListener(ev, () => {
        if (press) { clearTimeout(press.timer); press = null; }
      })
    );
    $('#screen').addEventListener('pointermove', (e) => {
      if (!press) return;
      if (Math.abs(e.clientX - press.x) + Math.abs(e.clientY - press.y) > 10) {
        clearTimeout(press.timer);
        press = null;
      }
    });

    document.addEventListener('keydown', (e) => {
      const inField = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
      const playerOn = $('#player').classList.contains('on');

      if (e.key === 'Escape') {
        if (document.fullscreenElement) return;
        if (playerOn) { closePlayer(); e.preventDefault(); }
        else if ($('#sheet').classList.contains('on')) closeSheet();
        return;
      }

      if (!playerOn) return;

      if (e.key === ' ' && !inField && e.target.tagName !== 'BUTTON' && e.target.tagName !== 'A') {
        e.preventDefault();
        toggle();
        showUI();
        return;
      }
      if (e.key === 'ArrowLeft' && !inField) { e.preventDefault(); skip(-10); }
      if (e.key === 'ArrowRight' && !inField) { e.preventDefault(); skip(10); }
      if ((e.key === 'f' || e.key === 'F') && !inField) { toggleFullscreen(); }
      if ((e.key === 'm' || e.key === 'M') && !inField) { $('#p-mute').click(); }
    });
  }

  /* ---------------- esqueletos + boot ---------------- */

  function skeletonHTML() {
    const strip = `<div class="sk-strip">${Array.from({ length: 4 }, () => `
      <div class="sk-card">
        <div class="sk sk-thumb"></div>
        <div class="sk sk-line"></div>
        <div class="sk sk-line short"></div>
      </div>`).join('')}</div>`;
    const row = `
      <div class="sk-row">
        <div class="sk-row-head"><div class="sk sk-line"></div><div class="sk sk-line n"></div></div>
        ${strip}
      </div>`;
    return `
      <div class="sk-hero">
        <div class="sk sk-line sm"></div>
        <div class="sk sk-line lg"></div>
        <div class="sk sk-line md"></div>
        <div class="sk-btns">
          <div class="sk sk-btn"></div>
          <div class="sk sk-btn"></div>
        </div>
      </div>
      ${row}${row}${row}`;
  }

  const CHUNK = 300;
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
      play: (() => {
        let p = raw.play || '';
        /* HLS do xamadores exige referer do site: passa pelo proxy */
        if (/^https?:\/\/(www\.)?vazouxx\.com\/hls\//i.test(p)) {
          p = '/vazouxx/hls/' + p.split('/hls/')[1];
        }
        /* hosts com hotlink protection: /px/<host>/<arquivo> */
        const px = /^https?:\/\/(videos\.xsafadas\.net|videos\.mixputaria\.com|premium\.playernc\.com)\/(.+)$/i.exec(p);
        if (px) p = `/px/${px[1]}/${px[2]}`;
        return p;
      })(),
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
        if (!name || name.length < 2 || /^\d+$/.test(name)) continue;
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
    if (state.chainStarted) return;
    state.chainStarted = true;
    let appended = 0;
    let lastRender = 0;

    for (const s of todo) {
      let offset = offsets.get(s.key) || 0;
      const total = Number(s.count) || Infinity;

      while (offset < total) {
        let pack;
        try {
          const r = await fetch(url(`/feed?src=${encodeURIComponent(s.key)}&offset=${offset}&limit=${CHUNK_BG}`), { headers: authHeaders() });
          if (!r.ok) break;
          pack = await r.json();
        } catch { break; }

        const chunk = pack.items || [];
        if (!chunk.length) break;

        for (const raw of chunk) {
          const it = normalizeItem(raw, s.key);
          if (!it || state.seen.has(it.id)) continue;
          state.seen.add(it.id);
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

  async function loadBundledCatalog() {
    try {
      const r = await fetch('data/catalog.bin', { cache: 'force-cache' });
      if (!r.ok || !r.body) return null;
      if (typeof DecompressionStream === 'undefined') return null;
      const stream = r.body.pipeThrough(new DecompressionStream('gzip'));
      const text = await new Response(stream).text();
      const arr = JSON.parse(text);
      return Array.isArray(arr) ? arr : null;
    } catch { return null; }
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
      /* manifesto (fontes + categorias) — vai junto no APK */
      let manifest = null;
      try {
        const r = await fetch('data/sources.json', { cache: 'force-cache' });
        if (r.ok) manifest = await r.json();
      } catch { /* sem manifesto */ }
      const list = (manifest && Array.isArray(manifest.sources)) ? manifest.sources : [];

      state.sources = Object.fromEntries(list.map((s) => [s.key, s.label || s.key]));

      const catMap = new Map();
      for (const s of list) {
        for (const c of s.categories || []) {
          if (!c || !c.name) continue;
          catMap.set(c.name, (catMap.get(c.name) || 0) + (Number(c.n) || 0));
        }
      }

      /* 1) catálogo completo embutido no APK (não precisa de servidor) */
      const bundled = await loadBundledCatalog();
      if (bundled) {
        const seen = new Set();
        state.seen = seen;
        state.chainStarted = false;
        const items = [];
        for (const raw of bundled) {
          const it = normalizeItem(raw, raw.source);
          if (!it || seen.has(it.id)) continue;
          seen.add(it.id);
          items.push(it);
        }
        /* vídeos novos puxados no próprio aparelho (live.js) entram junto */
        try {
          for (const raw of (window.BRASA_LIVE?.items?.() || [])) {
            const it = normalizeItem(raw, raw.source);
            if (!it || seen.has(it.id)) continue;
            seen.add(it.id);
            items.push(it);
          }
        } catch { /* sem live */ }

        if (!items.length) throw new Error('catálogo vazio');

        sortItems(items);
        state.items = items;
        rebuildIndexes(items, catMap);
        render();
        startHero();
        if (force) toast(`${fmtNum(items.length)} ${isEN() ? 'videos loaded' : 'vídeos carregados'}`);
        return;
      }

      /* 2) fallback: pacote offline (versões antigas / sem WebView moderno) */
      const seen = new Set();
      state.seen = seen;
      state.chainStarted = false;
      const items = [];
      try {
        const r = await fetch('data/offline.json', { cache: 'force-cache' });
        if (r.ok) {
          const off = await r.json();
          for (const raw of off.items || []) {
            const it = normalizeItem(raw, 'offline');
            if (!it || seen.has(it.id)) continue;
            seen.add(it.id);
            items.push(it);
          }
        }
      } catch { /* sem pacote */ }

      if (!items.length) throw new Error('catálogo vazio');

      sortItems(items);
      state.items = items;
      rebuildIndexes(items, catMap);
      render();
      startHero();
    } catch (err) {
      screen.innerHTML = `
        <div class="empty" style="padding-top:90px">
          <div class="empty-ic">
            <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path fill="currentColor" d="M12 3 1.5 21h21L12 3zm0 5.2 6.6 11.3H5.4L12 8.2M11 11v4h2v-4h-2zm0 5v2h2v-2h-2z"/></svg>
          </div>
          <b>Catálogo não carregou</b>
          <p style="color:#6d6d86;font-size:10.5px;margin-top:10px">${esc(String(err.message || err))}</p>
          <button class="btn btn-info" id="retry" style="margin-top:18px;height:42px;padding:0 18px">Tentar de novo</button>
        </div>`;
    }
  }

  /* catálogo vivo: vídeos novos puxados direto da fonte, dentro do app */
  async function mergeLive() {
    if (!window.BRASA_LIVE) return;
    try {
      const live = await window.BRASA_LIVE.sync();
      if (!Array.isArray(live) || !live.length) return;

      let added = 0;
      for (const raw of live) {
        const it = normalizeItem(raw, raw.source);
        if (!it || state.seen.has(it.id)) continue;
        state.seen.add(it.id);
        state.items.push(it);
        added++;
      }

      if (added) {
        sortItems(state.items);
        rebuildIndexes(state.items, null);
        if (!$('#player')?.classList.contains('on') && !$('#sheet')?.classList.contains('on')) render();
      }
    } catch { /* sem rede, segue o catálogo do servidor */ }
  }

  function clockWidget() {
    const d = new Date();
    $('#clock').textContent = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
    setTimeout(clockWidget, 20000);
  }

  function bindImages() {
    document.addEventListener('load', (e) => {
      const el = e.target;
      if (el instanceof HTMLImageElement && el.classList.contains('card-img')) el.classList.add('ok');
    }, true);
    document.addEventListener('error', (e) => {
      const el = e.target;
      if (el instanceof HTMLImageElement && el.classList.contains('card-img')) {
        const art = el.parentElement;
        el.remove();
        art?.classList.add('ph');
      }
    }, true);
  }

  function fitDevice() {
    const d = $('#device');
    if (!d) return;
    if (window.innerWidth <= 520) { d.style.transform = ''; return; }
    const scale = Math.min(1, (window.innerHeight - 20) / 870);
    d.style.transform = `scale(${scale.toFixed(4)})`;
  }

  function init() {
    clockWidget();
    fitDevice();
    bindImages();
    window.addEventListener('resize', fitDevice);
    bindNav();
    bindGestures();
    loadKey().then((k) => {
      state.key = k;
      if (!k.ok) { openGate(); return; }
      if (state.view === 'profile') render();
      startApp();
    });
    $('#ub-go').onclick = openUpdate;
    $('#ub-x').onclick = () => {
      $('#update-bar').hidden = true;
      if (lastUpdate) {
        try { localStorage.setItem('brasa.skipUpdate', lastUpdate.version); } catch { /* privado */ }
      }
    };

    document.addEventListener('visibilitychange', () => {
      if (document.hidden && P.item) saveProgress();
    });
    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
