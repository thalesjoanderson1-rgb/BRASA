/* NOVA — comportamento no APK (injetado só no build) */
(function () {
  const cap = window.Capacitor;
  const isNative = !!(cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform());

  document.documentElement.classList.add(isNative ? 'native' : 'web');
  if (!isNative) return;

  const KEY = 'nova.server';
  const getServer = () => { try { return localStorage.getItem(KEY) || ''; } catch { return ''; } };

  /* se o catálogo falhar, deixa apontar o servidor ali mesmo */
  function enhanceError() {
    const blocks = document.querySelectorAll('.empty');
    for (const el of blocks) {
      if (!/cat[áa]logo n[ãa]o carregou/i.test(el.textContent)) continue;
      if (el.querySelector('.nsrv')) continue;

      const box = document.createElement('div');
      box.className = 'nsrv';
      box.innerHTML = `
        <p class="nsrv-lbl">servidor em uso: <b>${getServer() || 'mesma origem'}</b></p>
        <input id="nsrv-in" type="url" inputmode="url" placeholder="http://192.168.0.11:5179" value="${getServer()}">
        <button id="nsrv-go" type="button">Conectar</button>`;

      el.appendChild(box);

      box.querySelector('#nsrv-go').addEventListener('click', () => {
        const value = box.querySelector('#nsrv-in').value.trim().replace(/\/+$/, '');
        try {
          if (value) localStorage.setItem(KEY, value);
          else localStorage.removeItem(KEY);
        } catch (e) { /* modo privado */ }
        location.reload();
      });
    }
  }

  document.addEventListener('DOMContentLoaded', enhanceError);
  new MutationObserver(enhanceError).observe(document.documentElement, { childList: true, subtree: true });

  /* links internos que só existem no servidor (ex.: explore.html) */
  document.addEventListener('click', (e) => {
    const link = e.target.closest && e.target.closest('a[href$="explore.html"]');
    if (!link) return;
    let base = '';
    try { base = (localStorage.getItem(KEY) || '').replace(/\/+$/, ''); } catch (err) { return; }
    if (base) link.href = base + '/explore.html';
  }, true);

  /* botão voltar do Android: nunca fecha o app no meio de algo */
  function handleBack() {
    const player = document.getElementById('player');
    if (player && player.classList.contains('on')) {
      (document.getElementById('p-error')?.querySelector('#p-error-close')
        || document.getElementById('p-back'))?.click();
      return true;
    }

    const sheet = document.getElementById('sheet');
    if (sheet && sheet.classList.contains('on')) {
      document.getElementById('scrim')?.click();
      return true;
    }

    if (location.pathname.endsWith('explore.html')) {
      history.length > 1 ? history.back() : (location.href = './');
      return true;
    }

    const activeTab = document.querySelector('.tab.active')?.dataset.view;
    if (activeTab && activeTab !== 'home') {
      document.querySelector('.tab[data-view="home"]')?.click();
      return true;
    }

    return false;
  }

  const AppPlugin = window.Capacitor?.Plugins?.App;
  if (AppPlugin) {
    AppPlugin.addListener('backButton', () => {
      if (!handleBack()) AppPlugin.minimizeApp?.();
    });
  } else {
    document.addEventListener('backbutton', (e) => {
      if (handleBack()) e.preventDefault?.();
    });
  }

  /* lock de orientação quando disponível */
  try {
    if (screen.orientation && screen.orientation.lock) screen.orientation.lock('portrait').catch(() => {});
  } catch (e) { /* noop */ }
})();
