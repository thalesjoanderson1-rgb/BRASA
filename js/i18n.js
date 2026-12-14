/* BRASA — i18n (pt-BR / en). traduz o DOM depois de cada render. */
(() => {
  const KEY = 'brasa.lang';

  /* sem escolha salva: segue o idioma do aparelho (pt → português, resto → inglês) */
  function detectLang() {
    let stored = null;
    try { stored = localStorage.getItem(KEY); } catch { /* modo privado */ }
    if (stored === 'pt' || stored === 'en') return stored;

    const list = (navigator.languages && navigator.languages.length)
      ? navigator.languages
      : [navigator.language || 'en'];

    return list.some((l) => String(l).toLowerCase().startsWith('pt')) ? 'pt' : 'en';
  }

  const getLang = () => detectLang();

  const EN = {
    /* navegação */
    'Início': 'Home',
    'Buscar': 'Search',
    'Minha lista': 'My list',
    'Perfil': 'Profile',
    'Vídeos': 'Videos',
    'VÍDEOS': 'VIDEOS',
    'Categorias': 'Categories',
    'Modelos': 'Models',
    'ASSISTIDOS': 'WATCHED',
    'SALVOS': 'SAVED',

    /* home */
    'Continuar assistindo': 'Continue watching',
    'Novos': 'New',
    'Modelos em alta': 'Trending models',
    'Pornô longo': 'Long videos',
    'Catálogo': 'Catalog',
    'Continuar': 'Resume',
    'EM ALTA ·': 'TRENDING ·',

    /* busca */
    'Todas': 'All',
    'Limpar filtros': 'Clear filters',
    'Tentar de novo': 'Try again',
    'Nada por aqui': 'Nothing here',
    'Tenta outra palavra, modelo ou categoria.': 'Try another word, model or category.',
    'Ajusta os filtros pra ver o catálogo.': 'Adjust the filters to see the catalog.',
    'Nenhum nome': 'No names',
    'Nome da modelo...': 'Model name...',
    'Título, modelo, tag...': 'Title, model, tag...',
    'Buscar no catálogo': 'Search the catalog',
    'Buscar modelo': 'Search model',
    'Limpar busca': 'Clear search',
    'Tipo de busca': 'Search type',
    'Categoria': 'Category',
    'Destaque': 'Featured',
    'Resultados para': 'Results for',

    /* sheet / player */
    'Assistir': 'Watch',
    'Retomar': 'Resume',
    'Salvar': 'Save',
    'Cancelar': 'Cancel',
    'Fechar': 'Close',
    'Sem descrição.': 'No description.',
    'Salvar na minha lista': 'Save to my list',
    'Remover da minha lista': 'Remove from my list',
    'Sem fonte de vídeo': 'No video source',
    'Pausar': 'Pause',
    'Reproduzir': 'Play',
    'Ativar som': 'Unmute',
    'Silenciar': 'Mute',
    'Tela cheia': 'Fullscreen',
    'Sair da tela cheia': 'Exit fullscreen',
    'Não consegui carregar': 'Could not load',
    'Catálogo não carregou': 'Catalog did not load',
    'Confere se o servidor está rodando.': 'Check if the server is running.',

    /* perfil */
    'Sua lista tá vazia': 'Your list is empty',
    'Segura o dedo em qualquer vídeo pra salvar aqui.': 'Press and hold any video to save it here.',
    'Explorar catálogo': 'Browse catalog',
    'Rebuscar catálogo': 'Reload catalog',
    'Limpar histórico': 'Clear history',
    'Sobre o app': 'About',
    'Editar perfil': 'Edit profile',
    'perfil local · sem conta': 'local profile · no account',
    'nome': 'name',
    'cor': 'color',
    'seu nome': 'your name',
    'idioma': 'language',
    'perfil local': 'local profile',

    /* avisos */
    'Removido da lista': 'Removed from list',
    'Salvo na lista': 'Saved to list',
    'Catálogo ainda carregando': 'Catalog still loading',
    'Perfil atualizado': 'Profile updated',
    'Histórico limpo': 'History cleared',
    'Recarregando catálogo...': 'Reloading catalog...',
    'Não deu pra recarregar o catálogo': 'Could not reload the catalog',
  };

  /* regras para textos montados com número */
  const RULES = [
    [/^(\d+)\s*vídeos?$/, '$1 videos'],
    [/^(\d+)\s*vídeo(s)?$/, '$1 video'],
    [/^(\d+)\s*min restantes$/, '$1 min left'],
    [/de (\d+) títulos$/, 'of $1 titles'],
  ];

  const lang = getLang();
  if (lang === 'en') document.documentElement.lang = 'en';

  const translateText = (text) => {
    const trimmed = text.trim();
    if (!trimmed) return text;

    if (EN[trimmed]) return text.replace(trimmed, EN[trimmed]);

    for (const [re, rep] of RULES) {
      if (re.test(trimmed)) return text.replace(trimmed, trimmed.replace(re, rep));
    }
    return text;
  };

  const ATTRS = ['placeholder', 'aria-label', 'title'];

  function translateNode(node) {
    if (getLang() !== 'en') return;

    if (node.nodeType === 3) {
      const next = translateText(node.nodeValue);
      if (next !== node.nodeValue) node.nodeValue = next;
      return;
    }
    if (node.nodeType !== 1) return;

    if (node.classList && (node.classList.contains('card-name') || node.classList.contains('sheet-title'))) return;

    for (const attr of ATTRS) {
      if (node.hasAttribute && node.hasAttribute(attr)) {
        const v = node.getAttribute(attr);
        const nv = translateText(v);
        if (nv !== v) node.setAttribute(attr, nv);
      }
    }
  }

  function translateAll(root = document.body) {
    if (!root) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    let n = walker.currentNode;
    while (n) {
      translateNode(n);
      n = walker.nextNode();
    }
  }

  let scheduled = false;
  function scheduleTranslate() {
    if (getLang() !== 'en' || scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      translateAll();
    });
  }

  window.BRASA_I18N = {
    getLang,
    setLang(next) {
      try { localStorage.setItem(KEY, next); } catch { /* privado */ }
      document.documentElement.lang = next === 'en' ? 'en' : 'pt-BR';
      window.dispatchEvent(new CustomEvent('brasa:lang', { detail: next }));
    },
    translateAll,
  };

  document.addEventListener('DOMContentLoaded', () => {
    translateAll();
    new MutationObserver(scheduleTranslate).observe(document.body, { childList: true, subtree: true });
    window.addEventListener('brasa:lang', (e) => {
      if (e.detail === 'en') translateAll();
    });
  });
})();
