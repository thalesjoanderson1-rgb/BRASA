/* BRASA — catálogo vivo: puxa vídeos novos direto das fontes, dentro do app.
   100% nativo: as chamadas às APIs/páginas dos sites passam pelo proxy local
   (LocalProxy /lf), então CORS/referer não atrapalham. O que entra fica salvo
   em localStorage e é mesclado ao catálogo embutido no próximo boot. */
(() => {
  const KEY = 'brasa.live';
  const LAST = 'brasa.liveAt';
  const MAX = 1200;
  const INTERVAL = 3 * 60 * 60 * 1000; // 3h
  const PER_SOURCE = 12;
  const PER_DETAIL = 6; /* fontes que abrem a página do post: menos itens por sync */

  const read = (k, fb) => { try { return JSON.parse(localStorage.getItem(k)) ?? fb; } catch { return fb; } };
  const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* quota */ } };

  const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#038': '&', '#8211': '–', '#8217': "'", '#8216': "'", '#8220': '"', '#8221': '"', '#8230': '…' };
  const dec = (s = '') => String(s).replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d)).replace(/&([#a-z0-9]+);/gi, (m, e) => ENT[e.toLowerCase()] ?? m);
  const strip = (h = '') => dec(String(h).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

  /* ---------- proxy local ---------- */
  let proxyBase = '';
  async function proxy() {
    if (proxyBase) return proxyBase;
    for (let p = 8791; p <= 8795; p++) {
      try {
        const r = await fetch(`http://127.0.0.1:${p}/ping`, { cache: 'no-store' });
        if (r.ok) {
          const j = await r.json().catch(() => null);
          if (j && j.local) { proxyBase = `http://127.0.0.1:${p}`; return proxyBase; }
        }
      } catch { /* porta fechada */ }
    }
    return '';
  }

  async function lf(url, ms = 15000) {
    const b = await proxy();
    if (!b) return null;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), ms);
    try {
      return await fetch(`${b}/lf?u=${encodeURIComponent(url)}`, { signal: ctl.signal, cache: 'no-store' });
    } catch { return null; }
    finally { clearTimeout(timer); }
  }
  async function lfText(url) { const r = await lf(url); return r && r.ok ? r.text() : null; }
  async function lfJson(url) { const t = await lfText(url); if (!t) return null; try { return JSON.parse(t); } catch { return null; } }

  /* ---------- normalização de play (mesma regra do app) ---------- */
  function mapPlay(raw) {
    let p = String(raw || '');
    if (/^https?:\/\/(www\.)?vazouxx\.com\/hls\//i.test(p)) return '/vazouxx/hls/' + p.split('/hls/')[1];
    const px = /^https?:\/\/(videos\.xsafadas\.net|videos\.mixputaria\.com|premium\.playernc\.com|cdn1\.xvideospacks\.com)\/(.+)$/i.exec(p);
    if (px) return `/px/${px[1]}/${px[2]}`;
    return p;
  }

  /* valida via proxy /lf (host sem CORS no browser, ex. CDNs com hotlink) */
  async function playOkLf(url) {
    const b = await proxy();
    if (!b) return false;
    try {
      const r = await fetch(`${b}/lf?u=${encodeURIComponent(url)}`, { cache: 'no-store' });
      if (r.status !== 200 && r.status !== 206) { try { r.body?.cancel?.(); } catch { /* */ } return false; }
      const ct = (r.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('mpegurl')) { const tx = await r.text(); return tx.startsWith('#EXTM3U'); }
      try { r.body?.cancel?.(); } catch { /* corpo grande */ }
      return /^(video\/|application\/octet-stream|binary\/)/i.test(ct) || ct === '';
    } catch { return false; }
  }

  /* o play toca no app? (sem Range: não dispara preflight; cancela o corpo se não for playlist) */
  async function playOk(play) {
    if (!play) return false;
    try {
      const b = await proxy();
      if (!b) return false;
      const isRel = play.startsWith('/');
      if (!isRel && !/^https?:/i.test(play)) return false;
      const url = isRel ? b + play : play;
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 14000);
      try {
        const r = await fetch(url, { signal: ctl.signal, cache: 'no-store' });
        if (r.status !== 200 && r.status !== 206) {
          try { r.body?.cancel?.(); } catch { /* */ }
          return isRel ? false : await playOkLf(play);
        }
        const ct = (r.headers.get('content-type') || '').toLowerCase();
        if (ct.includes('mpegurl') || /\.m3u8(\?|$)/i.test(play)) {
          const tx = await r.text();
          return tx.startsWith('#EXTM3U');
        }
        try { r.body?.cancel?.(); } catch { /* corpo grande */ }
        return /^(video\/|application\/octet-stream|binary\/)/i.test(ct) || ct === '';
      } catch {
        return isRel ? false : await playOkLf(play);
      } finally { clearTimeout(timer); }
    } catch { return false; }
  }

  /* ---------- helpers WordPress ---------- */
  const TTL = 12 * 3600 * 1000;
  async function taxMap(site, tax = 'categories') {
    const k = 'brasa.tax.' + tax + '.' + new URL(site).host;
    const c = read(k, null);
    if (c && Date.now() - c.t < TTL) return c.m;
    const arr = await lfJson(`${site}/wp-json/wp/v2/${tax}?per_page=100&_fields=id,name`);
    const m = {};
    for (const x of arr || []) m[x.id] = strip(x.name);
    if (arr) write(k, { t: Date.now(), m });
    return m;
  }

  async function mediaOf(site, ids) {
    const out = {};
    const list = [...new Set((ids || []).filter(Boolean))];
    for (let i = 0; i < list.length; i += 100) {
      const chunk = list.slice(i, i + 100);
      const arr = await lfJson(`${site}/wp-json/wp/v2/media?include=${chunk.join(',')}&per_page=100&_fields=id,source_url,media_details`);
      for (const m of arr || []) {
        const s = m.media_details?.sizes || {};
        out[m.id] = s.medium?.source_url || s.thumbnail?.source_url || s.post_thumbnail?.source_url || s.large?.source_url || m.source_url || '';
      }
    }
    return out;
  }

  function wpFields(extra = '') {
    return ['id', 'date', 'link', 'title', 'excerpt', 'categories', 'featured_media', 'meta', extra].filter(Boolean).join(',');
  }

  async function wpPosts(site, per = PER_SOURCE, extra = '') {
    const arr = await lfJson(`${site}/wp-json/wp/v2/posts?per_page=${per}&orderby=date&order=desc&_fields=${wpFields(extra)}`);
    return Array.isArray(arr) ? arr : [];
  }

  function extractMedia(html) {
    const list = [...new Set([...String(html || '').matchAll(/https?:\/\/[^"'\s<>)\\]+\.(?:mp4|m3u8)[^"'\s<>)\\]*/gi)].map((m) => m[0].replace(/\\\//g, '/')))];
    const ok = list.filter((u) => !/preview|trailer|_trailer|\.jpg|\.webp|\.png/i.test(u));
    return ok.find((u) => /\.mp4(\?|$)/i.test(u)) || ok.find((u) => /\.m3u8(\?|$)/i.test(u)) || null;
  }
  function ogImage(html) {
    const h = String(html || '');
    return dec((/property=["']og:image["'][^>]*content=["']([^"']+)["']/i.exec(h) || /content=["']([^"']+)["'][^>]*property=["']og:image["']/i.exec(h) || [])[1] || '');
  }
  function htmlAttr(html, name) {
    const m = new RegExp(`data-${name}=["']([^"']+)["']`, 'i').exec(String(html || ''));
    return m ? dec(m[1]) : '';
  }
  function ldVideo(html) {
    for (const m of String(html || '').matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
      let j; try { j = JSON.parse(m[1]); } catch { continue; }
      const list = Array.isArray(j) ? j : [j];
      for (const x of list) if (x && x['@type'] === 'VideoObject') return x;
    }
    return null;
  }
  function isoDur(v) {
    const m = /P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?/i.exec(String(v || ''));
    if (!m) return 0;
    return (+(m[1] || 0)) * 86400 + (+(m[2] || 0)) * 3600 + (+(m[3] || 0)) * 60 + (+(m[4] || 0));
  }

  const slugOf = (link) => String(link || '').replace(/\/+$/, '').split('/').pop() || '';

  function makeItem(source, p, extra) {
    const title = strip(extra.title || p.title?.rendered || p.title || '');
    if (!title) return null;
    const genres = (extra.genres || []).filter(Boolean).slice(0, 5);
    return {
      id: `${source}-${p.id}`,
      source,
      title,
      desc: strip(extra.desc || p.excerpt?.rendered || p.content?.rendered || '').slice(0, 280),
      date: extra.date || p.date || '',
      link: extra.link || p.link || '',
      thumb: extra.thumb || '',
      duration: extra.duration || 0,
      genres,
      models: extra.models || [],
      tags: extra.tags || [],
      primary: genres[0] || 'Novo',
      play: extra.play || '',
    };
  }

  /* ---------- fontes ---------- */

  const SOURCES = {
    /* WordPress com play derivado do slug */
    vazadosporno: {
      async list() {
        const site = 'https://vazadosporno.com';
        const posts = await wpPosts(site);
        const cm = await taxMap(site), mm = await mediaOf(site, posts.map((p) => p.featured_media));
        return posts.map((p) => {
          const y = String(p.date || '').slice(0, 4), mo = String(p.date || '').slice(5, 7), slug = slugOf(p.link);
          if (!slug || !y) return null;
          const it = makeItem('vazadosporno', p, { thumb: mm[p.featured_media] || '', genres: (p.categories || []).map((id) => cm[id]) });
          return it && { ...it, play: { abs: `https://hcdn01.vazadosporno.com/_img_/${y}/${mo}/${slug}/playlist.m3u8` } };
        }).filter(Boolean);
      },
    },

    xvideospacks: {
      async list() {
        const site = 'https://xvideospacks.com';
        const posts = await wpPosts(site);
        const cm = await taxMap(site), mm = await mediaOf(site, posts.map((p) => p.featured_media));
        return posts.map((p) => {
          const y = String(p.date || '').slice(0, 4), slug = slugOf(p.link);
          if (!slug || !y) return null;
          const it = makeItem('xvideospacks', p, { thumb: mm[p.featured_media] || '', genres: (p.categories || []).map((id) => cm[id]) });
          return it && { ...it, play: mapPlay(`https://cdn1.xvideospacks.com/${y}/${slug}/playlist.m3u8`) };
        }).filter(Boolean);
      },
    },

    /* WordPress: mp4 só aparece na página do post */
    famosasnuas: {
      async list() {
        const site = 'https://famosasnuas.net';
        const posts = await wpPosts(site, PER_DETAIL);
        const cm = await taxMap(site), mm = await mediaOf(site, posts.map((p) => p.featured_media));
        const out = [];
        for (const p of posts) {
          const html = await lfText(p.link);
          if (!html) continue;
          const play = mapPlay(extractMedia(html) || '');
          if (!play) continue;
          const it = makeItem('famosasnuas', p, { thumb: mm[p.featured_media] || ogImage(html), genres: (p.categories || []).map((id) => cm[id]) });
          const dur = html.match(/itemprop=["']duration["'][^>]*content=["']([^"']+)/i)?.[1] || '';
          if (it) { it.duration = it.duration || isoDur(dur); out.push({ ...it, play: { abs: play } }); }
        }
        return out;
      },
    },

    vazounudes: {
      async list() {
        const site = 'https://vazounudes.com';
        const posts = await wpPosts(site, PER_DETAIL);
        const cm = await taxMap(site), mm = await mediaOf(site, posts.map((p) => p.featured_media));
        const out = [];
        for (const p of posts) {
          const html = await lfText(p.link);
          if (!html) continue;
          const play = mapPlay(extractMedia(html) || '');
          if (!play) continue;
          const it = makeItem('vazounudes', p, { thumb: mm[p.featured_media] || ogImage(html), genres: (p.categories || []).map((id) => cm[id]) });
          if (it) out.push({ ...it, play: { abs: play } });
        }
        return out;
      },
    },

    mulherpelada: {
      async list() {
        const site = 'https://mulherpelada.blog';
        const posts = await wpPosts(site, PER_DETAIL);
        const cm = await taxMap(site), mm = await mediaOf(site, posts.map((p) => p.featured_media));
        const out = [];
        for (const p of posts) {
          const html = await lfText(p.link);
          if (!html) continue;
          const play = mapPlay(extractMedia(html) || '');
          if (!play) continue;
          const it = makeItem('mulherpelada', p, { thumb: mm[p.featured_media] || ogImage(html), genres: (p.categories || []).map((id) => cm[id]) });
          if (it) out.push({ ...it, play: { abs: play } });
        }
        return out;
      },
    },

    mixputaria: {
      async list() {
        const site = 'https://www.mixputaria.com';
        const posts = await wpPosts(site, PER_DETAIL);
        const cm = await taxMap(site), mm = await mediaOf(site, posts.map((p) => p.featured_media));
        const out = [];
        for (const p of posts) {
          const html = await lfText(p.link);
          if (!html) continue;
          const play = mapPlay(extractMedia(html) || p.meta?.video_url || '');
          if (!play) continue;
          const it = makeItem('mixputaria', p, { thumb: mm[p.featured_media] || ogImage(html), genres: (p.categories || []).map((id) => cm[id]) });
          if (it) out.push({ ...it, play: { abs: play } });
        }
        return out;
      },
    },

    xsafadas: {
      async list() {
        const site = 'https://www.xsafadas.net';
        const posts = await wpPosts(site, PER_DETAIL);
        const cm = await taxMap(site), mm = await mediaOf(site, posts.map((p) => p.featured_media));
        const out = [];
        for (const p of posts) {
          const html = await lfText(p.link);
          if (!html) continue;
          const play = mapPlay(extractMedia(html) || '');
          if (!play) continue;
          const it = makeItem('xsafadas', p, { thumb: mm[p.featured_media] || ogImage(html), genres: (p.categories || []).map((id) => cm[id]) });
          if (it) out.push({ ...it, play: { abs: play } });
        }
        return out;
      },
    },

    xamadores: {
      async list() {
        const site = 'https://xamadores.com';
        const posts = await wpPosts(site);
        const cm = await taxMap(site), mm = await mediaOf(site, posts.map((p) => p.featured_media));
        const out = [];
        for (const p of posts) {
          const ok = /^https?:\/\//i.test(p.meta?.video_url || '') ? p.meta.video_url : '';
          if (!ok) continue;
          const it = makeItem('xamadores', p, { thumb: mm[p.featured_media] || '', genres: (p.categories || []).map((id) => cm[id]) });
          if (it) out.push({ ...it, play: { abs: mapPlay(ok) } });
        }
        return out;
      },
    },

    /* putariaxvideos: post type `video`, m3u8 escondido no data-src da página */
    putariaxvideos: {
      async list() {
        const site = 'https://putariaxvideos.com';
        const arr = await lfJson(`${site}/wp-json/wp/v2/video?per_page=${PER_DETAIL}&orderby=date&order=desc&_fields=id,date,link,title,excerpt,video_category,featured_media`);
        if (!Array.isArray(arr)) return [];
        const cm = await taxMap(site, 'video_category'), mm = await mediaOf(site, arr.map((p) => p.featured_media));
        const out = [];
        for (const p of arr) {
          const html = await lfText(p.link);
          if (!html) continue;
          const src = htmlAttr(html, 'src');
          let play = /^https?:\/\//i.test(src) && /\.(m3u8|mp4)/i.test(src) ? src : extractMedia(html);
          if (!play) continue;
          play = mapPlay(play);
          const it = makeItem('putariaxvideos', p, { thumb: mm[p.featured_media] || '', genres: (p.video_category || []).map((id) => cm[id]) });
          const dur = htmlAttr(html, 'duration');
          if (it) {
            if (dur) { const q = dur.split(':').map(Number); it.duration = q.length === 3 ? q[0] * 3600 + q[1] * 60 + q[2] : q[0] * 60 + q[1]; }
            out.push({ ...it, play: { abs: play } });
          }
        }
        return out;
      },
    },

    /* fansporno: lista HTML + página do vídeo (token resolvido no app via /fp/) */
    fansporno: {
      async list() {
        const site = 'https://fansporno.com';
        const html = await lfText(site + '/videos');
        if (!html) return [];
        const chunks = html.split('<div class="video-item').slice(1, PER_DETAIL + 3);
        const out = [];
        for (const ch of chunks) {
          const id = /data-video-id="(\d+)"/.exec(ch)?.[1];
          const href = /href="(https:\/\/fansporno\.com\/videos\/[a-z0-9\-]+)"/i.exec(ch)?.[1];
          const title = strip(/class="video-item-title[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(ch)?.[1] || '');
          const img = /<img[^>]+src="(https:\/\/kore\.fansporno\.com\/[^"]+\.(?:jpg|webp))"/i.exec(ch)?.[1] || '';
          const durT = /<div[^>]*>\s*(\d{1,2}:\d{2}(?::\d{2})?)\s*<\/div>/.exec(ch)?.[1] || '';
          if (!id || !href || !title) continue;
          const page = await lfText(href);
          if (!page) continue;
          const ld = ldVideo(page) || {};
          const short = /\/videos\/([A-Za-z0-9]{4,12})\/embed/.exec(ld.embedUrl || '')?.[1];
          if (!short) continue;
          const genres = [...new Set([...page.matchAll(/<a href="https:\/\/fansporno\.com\/categorias\/([^"]+)" rel="tag"/g)].map((m) => m[1]))]
            .slice(0, 4).map((s) => s.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' '));
          let dur = isoDur(ld.duration || '');
          if (!dur && durT) { const q = durT.split(':').map(Number); dur = q.length === 3 ? q[0] * 3600 + q[1] * 60 + q[2] : q[0] * 60 + q[1]; }
          out.push({
            id: `fansporno-${id}`, source: 'fansporno', title: strip(ld.name || title),
            desc: strip(ld.description || '').slice(0, 280), date: ld.uploadDate || '',
            link: href, thumb: img, duration: dur, genres, models: [], tags: [],
            primary: genres.find((g) => /Onlyfans|Privacy/i.test(g)) || genres[0] || 'Onlyfans',
            play: { rel: `/fp/${short}/index.m3u8` },
          });
        }
        return out;
      },
    },

    /* os dois que já eram nativos: eromeporn + hotperis */
    eromeporn: {
      async list() {
        const site = 'https://eromeporn.com';
        const arr = await lfJson(`${site}/wp-json/wp/v2/posts?per_page=${PER_SOURCE}&_embed=1`);
        if (!Array.isArray(arr)) return [];
        return arr.map((post) => {
          const mp4 = extractMedia(post.content?.rendered || '');
          if (!mp4) return null;
          const media = post._embedded?.['wp:featuredmedia']?.[0];
          const s = media?.media_details?.sizes || {};
          const genres = (post._embedded?.['wp:term']?.[0] || []).map((t) => strip(t.name)).slice(0, 3);
          return makeItem('eromeporn', post, { thumb: s.medium?.source_url || s.thumbnail?.source_url || media?.source_url || '', genres, play: { abs: mapPlay(mp4) } });
        }).filter(Boolean);
      },
    },

    hotperis: {
      async list() {
        const arr = await lfJson(`https://hotperisvideo.com/wp-json/wp/v2/posts?per_page=${PER_SOURCE}&_embed=1`);
        if (!Array.isArray(arr)) return [];
        return arr.map((post) => {
          const guid = /mediadelivery\.net\/embed\/\d+\/([0-9a-f-]{36})/i.exec(post.content?.rendered || '')?.[1];
          if (!guid) return null;
          const media = post._embedded?.['wp:featuredmedia']?.[0];
          const s = media?.media_details?.sizes || {};
          const genres = (post._embedded?.['wp:term']?.[0] || []).map((t) => strip(t.name)).slice(0, 2);
          return makeItem('hotperis', post, { thumb: s.medium?.source_url || media?.source_url || '', genres, play: { abs: `https://vz-958cce5d-ceb.b-cdn.net/${guid}/playlist.m3u8` } });
        }).filter(Boolean);
      },
    },

    /* xv = xvideosputaria.com (WP REST + player choramais: /hls/{uuid}/playlist.m3u8) */
    xv: {
      async list() {
        const site = 'https://xvideosputaria.com';
        const arr = await lfJson(`${site}/wp-json/wp/v2/posts?per_page=${PER_DETAIL}&orderby=date&order=desc&_fields=id,date,link,title,excerpt,categories,featured_media`);
        if (!Array.isArray(arr)) return [];
        const cm = await taxMap(site), mm = await mediaOf(site, arr.map((p) => p.featured_media));
        const out = [];
        for (const p of arr) {
          const html = await lfText(p.link);
          if (!html) continue;
          const m = /video-player-d\.php\?id=([0-9a-f-]{36})/i.exec(html);
          const alt = /choramais\.com\/play\.php\?id=([0-9a-f-]{36})/i.exec(html);
          let play = '';
          if (m) play = `/hls/${m[1]}/playlist.m3u8`;
          else if (alt) play = `https://vazounudes.net/vids/${alt[1]}/play_480p.mp4`;
          if (!play) continue;
          const it = makeItem('xv', p, { thumb: mm[p.featured_media] || ogImage(html), genres: (p.categories || []).map((id) => cm[id]) });
          if (it) out.push({ ...it, play: play.startsWith('/') ? { rel: play } : { abs: play } });
        }
        return out;
      },
    },

    /* clube = clubeadulto.net (listagem HTML /latest-updates/ + /mp4?p=página no proxy local) */
    clube: {
      async list() {
        const site = 'https://clubeadulto.net';
        const html = await lfText(`${site}/latest-updates/`);
        if (!html) return [];
        const out = [];
        for (const raw of html.split('<div class="item').slice(1)) {
          if (out.length >= PER_DETAIL) break;
          const block = raw.slice(0, 3000);
          const link = /href="(https:\/\/clubeadulto\.net\/[^"?#]+\/)"/.exec(block)?.[1];
          if (!link || /\/(categories|models|search|latest-updates|top-rated|most-popular|quicks|login|signup)\//.test(link)) continue;
          const thumb = /src="(https:\/\/clubeadulto\.net\/contents\/videos_screenshots\/[^"]+\.jpg)"/.exec(block)?.[1] || /data-webp="(https:\/\/clubeadulto\.net\/[^"]+\.jpg)"/.exec(block)?.[1] || '';
          const id = (thumb && /videos_screenshots\/\d+\/(\d+)\//.exec(thumb)?.[1]) || /data-fav-video-id="(\d+)"/.exec(block)?.[1];
          const title = strip(dec(/title="([^"]*)"/.exec(block)?.[1] || /<strong class="title">([\s\S]*?)<\/strong>/.exec(block)?.[1] || ''));
          if (!id || !title) continue;
          const durRaw = /class="duration">([\d:]+)</.exec(block)?.[1] || '';
          const page = await lfText(link);
          let desc = '', dur = 0, genres = [];
          if (page) {
            const ld = ldVideo(page) || {};
            desc = strip(ld.description || '') || strip(dec(/property="og:description"[^>]*content="([^"]*)"/.exec(page)?.[1] || ''));
            dur = isoDur(ld.duration || '');
            genres = [...new Set([...page.matchAll(/href="https:\/\/clubeadulto\.net\/categories\/([^"\/]+)\/"/g)].map((m) => dec(m[1]).replace(/-/g, ' ')))].slice(0, 5);
          }
          if (!dur && durRaw) { const q = durRaw.split(':').map(Number); dur = q.length === 3 ? q[0] * 3600 + q[1] * 60 + q[2] : q[0] * 60 + q[1]; }
          out.push({
            id: `clube-${id}`, source: 'clube', title, desc: desc.slice(0, 280), date: '', link, thumb,
            duration: dur, genres, models: [], tags: [], primary: genres[0] || 'Amador', play: `/mp4?p=${encodeURIComponent(link)}`,
          });
        }
        return out;
      },
    },

    /* buceteiro = REST via ?rest_route + player playernc (uuid → /bcurl resolve o mp4) */
    buceteiro: {
      async list() {
        const site = 'https://buceteiro.com';
        const arr = await lfJson(`${site}/?rest_route=/wp/v2/posts&per_page=${PER_DETAIL}&orderby=date&order=desc&_fields=id,date,link,title,excerpt,featured_media`);
        if (!Array.isArray(arr)) return [];
        const mm = await mediaOf(site, arr.map((p) => p.featured_media));
        const b = await proxy();
        const out = [];
        for (const p of arr) {
          const html = await lfText(p.link);
          if (!html) continue;
          const uuid = /playernc\.com\/player\/player\.php\?uuid=([0-9a-f-]{36})/i.exec(html)?.[1];
          if (!uuid) continue;
          let loc = '';
          try {
            const r = await fetch(`${b}/bcurl?uuid=${uuid}`, { cache: 'no-store' });
            const j = await r.json();
            loc = (j && j.loc) || '';
          } catch { /* */ }
          if (!loc) continue;
          const it = makeItem('buceteiro', p, { thumb: mm[p.featured_media] || ogImage(html) });
          if (it) out.push({ ...it, play: mapPlay(loc) });
        }
        return out;
      },
    },

    /* pornobengala = WP REST + window.initials + CDN cdnv1.pornobengala.com */
    pornobengala: {
      async list() {
        const site = 'https://www.pornobengala.com';
        const arr = await lfJson(`${site}/wp-json/wp/v2/posts?per_page=${PER_DETAIL}&orderby=date&order=desc&_fields=id,date,link,title,excerpt,categories,featured_media`);
        if (!Array.isArray(arr)) return [];
        const cm = await taxMap(site), mm = await mediaOf(site, arr.map((p) => p.featured_media));
        const out = [];
        for (const p of arr) {
          const html = await lfText(p.link);
          if (!html) continue;
          let vd = null;
          const m = /window\.initials\s*=\s*(\{[\s\S]*?\});\s*<\/script>/.exec(html);
          if (m) { try { vd = JSON.parse(m[1])?.videoData || null; } catch { /* */ } }
          const em = vd && vd.videoURL ? (/\/(?:embed|video)[\/=](\d+)/i.exec(vd.videoURL) || /(\d+)\s*$/.exec(vd.videoURL) || [])[1] : 0;
          const embedId = Number(em) || 0;
          const cdn = (id, q = '_360p') => `https://cdnv1.pornobengala.com/contents/videos/${Math.floor(id / 1000) * 1000}/${id}/${id}${q}.mp4`;
          const cands = [...new Set([...(embedId ? [cdn(embedId), cdn(embedId, '_480p')] : []), cdn(Number(p.id)), cdn(Number(p.id), '_480p')])];
          let play = '';
          for (const c of cands) { if (await playOk(c)) { play = c; break; } }
          if (!play) continue;
          const it = makeItem('pornobengala', p, { thumb: mm[p.featured_media] || ogImage(html), genres: (p.categories || []).map((id) => cm[id]) });
          if (it) out.push({ ...it, play });
        }
        return out;
      },
    },

    /* KVS: tubepussy.org e xvideosonly.com — /latest-updates/ + /mp4?p=página no proxy local */
    tubepussy: {
      async list() { return kvsList('tubepussy', 'https://tubepussy.org'); },
    },
    xvideosonly: {
      async list() { return kvsList('xvideosonly', 'https://xvideosonly.com'); },
    },
  };

  async function kvsList(source, site) {
    const html = await lfText(`${site}/latest-updates/`);
    if (!html) return [];
    const out = [];
    for (const raw of html.split('<div class="item').slice(1)) {
      if (out.length >= PER_DETAIL) break;
      const block = raw.slice(0, 2600);
      const link = /href="(https?:\/\/[^"]+\/)"/.exec(block)?.[1];
      if (!link) continue;
      const title = strip(dec(/title="([^"]*)"/.exec(block)?.[1] || /<strong class="title">([\s\S]*?)<\/strong>/.exec(block)?.[1] || ''));
      if (!title) continue;
      const thumb = dec(/data-original="([^"]+)"/.exec(block)?.[1] || /src="(https?:\/\/[^"]*videos_screenshots[^"]*)"/.exec(block)?.[1] || '');
      const durRaw = /class="[^"]*duration[^"]*"[^>]*>([\d:]+)</.exec(block)?.[1] || '';
      let dur = 0;
      if (durRaw) { const q = durRaw.split(':').map(Number); dur = q.length === 3 ? q[0] * 3600 + q[1] * 60 + q[2] : q[0] * 60 + q[1]; }
      const id = String(link).replace(/\/+$/, '').split('/').filter(Boolean).pop();
      out.push({
        id: `${source}-${id}`, source, title, desc: '', date: '', link, thumb,
        duration: dur, genres: [], models: [], tags: [], primary: 'Amador', play: `/mp4?p=${encodeURIComponent(link)}`,
      });
    }
    return out;
  };

  async function fetchSource(name, cfg) {
    const list = await cfg.list();
    const checked = await Promise.all((list || []).map(async (raw) => {
      if (!raw || !raw.play) return null;
      const play = typeof raw.play === 'string' ? raw.play : (raw.play.rel || raw.play.abs || '');
      if (!play) return null;
      if (!(await playOk(play))) return null;
      return { ...raw, play };
    }));
    return checked.filter(Boolean);
  }

  async function sync(force) {
    const last = Number(localStorage.getItem(LAST) || 0);
    if (!force && Date.now() - last < INTERVAL) return read(KEY, []);
    if (!(await proxy())) return read(KEY, []);

    const old = read(KEY, []);
    const oldIds = new Set(old.map((i) => i.id));
    let fresh = 0;
    const found = [];
    const results = await Promise.allSettled(Object.keys(SOURCES).map((name) => fetchSource(name, SOURCES[name])));
    for (const res of results) {
      if (res.status !== 'fulfilled') continue;
      for (const it of res.value || []) {
        if (!oldIds.has(it.id)) fresh++;
        found.push(it);
      }
    }

    if (!found.length) { localStorage.setItem(LAST, String(Date.now())); return old; }

    const seen = new Set(found.map((i) => i.id));
    const merged = [...found, ...old.filter((i) => !seen.has(i.id))].slice(0, MAX);

    write(KEY, merged);
    try { localStorage.setItem(LAST, String(Date.now())); localStorage.setItem('brasa.liveNew', String(fresh)); } catch { /* quota */ }
    return merged;
  }

  window.BRASA_LIVE = {
    sync,
    items: () => read(KEY, []),
    lastSync: () => Number(localStorage.getItem(LAST) || 0),
    lastNew: () => Number(localStorage.getItem('brasa.liveNew') || 0),
  };
})();
