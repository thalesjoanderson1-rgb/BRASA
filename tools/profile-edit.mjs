/* edição de perfil: nome + cor do avatar, salvo em localStorage */

import fs from 'node:fs';

const file = 'js/app.js';
let s = fs.readFileSync(file, 'utf8');

/* ---- estado do perfil ---- */
s = s.replace(
  "    heroIndex: 0,\n  };",
  `    heroIndex: 0,
    profile: readJSON('brasa.profile', { name: 'He', color: '#ff4438' }),
    editingProfile: false,
  };`
);

/* ---- ler catálogo: garante unicidade ---- */
if (!s.includes('brasa.profile')) {
  console.log('! estado do perfil não aplicado');
}

/* ---- viewProfile com cabeçalho editável ---- */
const oldHead = `      <div class="profile-head">
        <div class="profile-av" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="28" height="28"><path fill="currentColor" d="M12 4a4 4 0 1 1 0 8 4 4 0 0 1 0-8zm0 10c4.4 0 8 2.2 8 5v1H4v-1c0-2.8 3.6-5 8-5z"/></svg>
        </div>
        <div>
          <div class="profile-name">He</div>
          <div class="profile-tag">perfil local · sem conta</div>
        </div>
      </div>`;

const newHead = `      <div class="profile-head">
        <div class="profile-av" style="background:${state.profile.color}">
          <span>${esc(initialsOf(state.profile.name))}</span>
        </div>
        <div style="flex:1;min-width:0">
          <div class="profile-name">${esc(state.profile.name)}</div>
          <div class="profile-tag">perfil local · sem conta</div>
        </div>
        <button class="icon-btn-sq" id="edit-profile" aria-label="Editar perfil" style="flex:0 0 38px;width:38px;height:38px">
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M4 17.2V20h2.8L17 9.8 14.2 7 4 17.2zM19.7 7.3a1 1 0 0 0 0-1.4l-1.6-1.6a1 1 0 0 0-1.4 0l-1.3 1.3L18.4 8l1.3-.7z"/></svg>
        </button>
      </div>
      ${state.editingProfile ? profileForm() : ''}`;

if (!s.includes(oldHead)) {
  console.log('! cabeçalho do perfil não encontrado (já alterado?)');
} else {
  s = s.replace(oldHead, newHead);
}

/* ---- funções auxiliares + formulário ---- */
const anchor = '  function viewProfile() {';
const helpers = `  const initialsOf = (name) => {
    const parts = String(name || '').trim().split(/\\s+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[1][0]).toUpperCase();
  };

  const PROFILE_COLORS = ['#ff4438', '#ff8a5c', '#ffc857', '#6ee7a8', '#5cc8ff', '#b48cff'];

  function profileForm() {
    return \`
      <div class="pedit">
        <label for="p-name">nome</label>
        <input id="p-name" type="text" maxlength="24" value="\${esc(state.profile.name)}" placeholder="seu nome" autocomplete="off" />

        <label>cor</label>
        <div class="pcolors">
          \${PROFILE_COLORS.map((c) => \`<button class="pcolor \${c === state.profile.color ? 'on' : ''}" data-color="\${c}" style="background:\${c}" aria-label="cor \${c}"></button>\`).join('')}
        </div>

        <div class="pactions">
          <button class="btn btn-play" id="p-save">Salvar</button>
          <button class="btn btn-info" id="p-cancel">Cancelar</button>
        </div>
      </div>\`;
  }

`;
if (!s.includes('function profileForm')) {
  s = s.replace(anchor, helpers + anchor);
}

fs.writeFileSync(file, s);
console.log('viewProfile:', s.includes('profileForm()') ? 'ok' : 'falhou');
console.log('estado:', s.includes('brasa.profile') ? 'ok' : 'falhou');
