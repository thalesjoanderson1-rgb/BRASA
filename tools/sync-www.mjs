#!/usr/bin/env node
/* copia a versão web para www/ (webDir do Capacitor) */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WWW = path.join(ROOT, 'www');

const files = [
  ['index.html', 'index.html'],
  ['css/app.css', 'css/app.css'],
  ['js/app.js', 'js/app.js'],
  ['js/i18n.js', 'js/i18n.js'],
  ['js/ads.js', 'js/ads.js'],
  ['js/live.js', 'js/live.js'],
  ['js/keys.js', 'js/keys.js'],
  ['js/vendor/hls.min.js', 'js/vendor/hls.min.js'],
  ['assets/icon.svg', 'assets/icon.svg'],
  ['manifest.webmanifest', 'manifest.webmanifest'],
];

async function main() {
  await fs.rm(WWW, { recursive: true, force: true });
  for (const [from, to] of files) {
    const dest = path.join(WWW, to);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(path.join(ROOT, from), dest);
  }

  /* APK: css/js extras, moldura desligada e servidor padrão */
  const native = ['native/native.css', 'native/native.js'];
  for (const f of native) {
    const dest = path.join(WWW, f);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(path.join(ROOT, f), dest);
  }

  const idx = path.join(WWW, 'index.html');
  let html = await fs.readFile(idx, 'utf8');

  /* versão do app (usada pelo verificador de atualização) */
  const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
  const version = pkg.version || '1.0.0';
  html = html.replace(/<meta name="app-version"[^>]*>/, '');
  html = html.replace('</head>', `<meta name="app-version" content="${version}" />\n</head>`);

  html = html.replace('</head>', '<link rel="stylesheet" href="native/native.css" />\n</head>');
  html = html.replace('<script src="js/app.js', '<script src="native/native.js"></script>\n<script src="js/app.js');

  const server = process.env.NOVA_DEFAULT_SERVER;
  if (server) {
    const list = JSON.stringify([server, ...(process.env.NOVA_ALT_SERVERS || '').split(',').map((s) => s.trim()).filter(Boolean)]);
    const tag = `<script>try{window.BRASA_BOOT={server:${JSON.stringify(server)},servers:${list}};if(!localStorage.getItem('nova.server'))localStorage.setItem('nova.server',${JSON.stringify(server)})}catch(e){}</script>\n`;
    html = html.replace('<script src="native/native.js', tag + '<script src="native/native.js');
    console.log(`servidor padrão injetado: ${server}`);
  }

  await fs.writeFile(idx, html);

  console.log(`www/ sincronizado (${files.length + native.length} arquivos)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
