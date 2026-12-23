/* BRASA — anúncios. O slot é um container; o conteúdo do ads.json é montado
   depois do render (script criado via DOM, iframe via innerHTML). */
(() => {
  let cfg = null;
  let base = '';
  let ready = false;

  async function init(getBase) {
    try { base = (getBase && getBase()) || ''; } catch { base = ''; }
    try {
      const r = await fetch(`${base}/data/ads.json?t=${Date.now()}`, { cache: 'no-store' });
      if (r.ok) cfg = JSON.parse((await r.text()).replace(/^\uFEFF/, ''));
    } catch { cfg = null; }
    ready = !!(cfg && cfg.enabled);
    if (ready) mount();
    return ready;
  }

  const isOn = () => ready && cfg && cfg.enabled;

  /* placeholder: o conteúdo entra no mount() */
  function slot(name) {
    if (!isOn()) return '';
    const s = cfg.slots && cfg.slots[name];
    if (!s || !s.html) return '';
    return `<div class="ad-slot" data-ad="${name}" style="margin:16px 20px 6px;min-height:${s.height || 60}px"></div>`;
  }

  /* injeta HTML executando os <script> (innerHTML não executa) */
  function inject(el, html) {
    const tpl = document.createElement('div');
    tpl.innerHTML = html.trim();

    for (const node of [...tpl.childNodes]) {
      if (node.nodeType === 1 && node.tagName === 'SCRIPT') {
        const s = document.createElement('script');
        for (const a of node.attributes) s.setAttribute(a.name, a.value);
        s.text = node.textContent;
        el.appendChild(s);
      } else {
        el.appendChild(node.cloneNode(true));
      }
    }
  }

  let mounting = false;
  function mount() {
    if (!isOn() || mounting) return;
    mounting = true;

    try {
      for (const el of document.querySelectorAll('.ad-slot:not([data-mounted])')) {
        const name = el.dataset.ad;
        const s = cfg.slots && cfg.slots[name];
        if (!s || !s.html) { el.dataset.mounted = '1'; continue; }
        el.dataset.mounted = '1';
        inject(el, s.html);
      }
    } catch { /* silencioso */ }

    mounting = false;
  }

  /* preroll VAST (opcional) */
  function parseVast(xml) {
    const files = [...xml.matchAll(/<MediaFile([^>]*)>([\s\S]*?)<\/MediaFile>/gi)].map((m) => {
      const attrs = m[1];
      const url = m[2].trim();
      const type = /type="([^"]+)"/i.exec(attrs)?.[1] || '';
      const height = Number(/height="(\d+)"/i.exec(attrs)?.[1] || 0);
      const bitrate = Number(/bitrate="(\d+)"/i.exec(attrs)?.[1] || 0);
      return { url, type, height, bitrate };
    }).filter((f) => /mp4|webm/i.test(f.type) || /\.(mp4|webm)(\?|$)/i.test(f.url));

    if (!files.length) return null;
    files.sort((a, b) => (b.height - a.height) || (b.bitrate - a.bitrate));
    return files[0];
  }

  async function preroll() {
    if (!isOn()) return null;
    const p = cfg.slots && cfg.slots.player;
    if (!p || p.type !== 'vast' || !p.url) return null;

    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), p.timeout || 3500);
      const r = await fetch(p.url, { cache: 'no-store', signal: ctrl.signal });
      clearTimeout(timer);
      if (!r.ok) return null;

      const file = parseVast(await r.text());
      if (!file) return null;
      return { url: file.url, skipAfter: Number(p.skipAfter) || 5 };
    } catch { return null; }
  }

  document.addEventListener('DOMContentLoaded', () => {
    new MutationObserver(() => mount()).observe(document.body, { childList: true, subtree: true });
  });

  window.BRASA_ADS = { init, slot, preroll, isOn, mount };
})();
