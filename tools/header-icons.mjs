/* troca o ícone de aleatório por um ícone de vídeo e remove o avatar "H" do topo */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(ROOT, 'index.html');
let html = fs.readFileSync(file, 'utf8');

/* ícone de vídeo: moldura de filme com play */
const videoIcon = '<svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true">' +
  '<path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" ' +
  'd="M3.5 5.5h17v13h-17z"/>' +
  '<path fill="currentColor" d="M10.2 9.2 15 12l-4.8 2.8z"/>' +
  '<path fill="none" stroke="currentColor" stroke-width="1.7" d="M7.5 5.5v13M16.5 5.5v13"/>' +
  '</svg>';

html = html.replace(
  /<svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true"><path fill="currentColor" d="M5 3h4v2H5v14h4v2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zm9\.5[\s\S]*?<\/svg>/,
  videoIcon
);

html = html.replace(/\s*<button class="avatar" id="btn-profile"[^>]*>H<\/button>/, '');

fs.writeFileSync(file, html);

const stillHasAvatar = /class="avatar"/.test(html.split('</header>')[0]);
console.log('avatar no header:', stillHasAvatar ? 'AINDA PRESENTE' : 'removido');
console.log('ícone de vídeo:', /M3\.5 5\.5h17v13h-17z/.test(html) ? 'ok' : 'NÃO aplicado');
