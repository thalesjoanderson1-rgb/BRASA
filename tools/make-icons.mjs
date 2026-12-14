#!/usr/bin/env node
/**
 * BRASA — gera ícone, adaptive icon, splash e ícone do PWA a partir de um SVG.
 * usa sharp (devDependency) só pra rasterizar.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RES = path.join(ROOT, 'android', 'app', 'src', 'main', 'res');

const BG = '#0a0a0f';

/* chama (silhueta de fogo) + play no núcleo */
const flamePath = 'M13.5.67s.74 2.65.74 4.8c0 2.06-1.35 3.73-3.41 3.73-2.07 0-3.63-1.67-3.63-3.73l.03-.36C5.21 7.51 4 10.62 4 14c0 4.42 3.58 8 8 8s8-3.58 8-8C20 8.61 17.41 3.8 13.5.67z';
const innerPath = 'M11.71 19c-1.78 0-3.22-1.4-3.22-3.14 0-1.62 1.05-2.76 2.81-3.12 1.77-.36 3.6-1.21 4.62-2.58.39 1.29.59 2.65.59 4.04 0 2.65-2.15 4.8-4.8 4.8z';

const svgIcon = (size, { rounded = true } = {}) => `
<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="g" x1="0" y1="1" x2="0.4" y2="0">
      <stop offset="0" stop-color="#ff3a2e"/>
      <stop offset="1" stop-color="#ffa25c"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.5" cy="0.42" r="0.55">
      <stop offset="0" stop-color="#ff6a3d" stop-opacity="0.28"/>
      <stop offset="1" stop-color="#ff6a3d" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="512" height="512" ${rounded ? 'rx="118"' : ''} fill="${BG}"/>
  <rect width="512" height="512" ${rounded ? 'rx="118"' : ''} fill="url(#glow)"/>
  <g transform="translate(38 34) scale(18.2)">
    <path fill="url(#g)" d="${flamePath}"/>
    <path fill="${BG}" d="${innerPath}"/>
  </g>
  <path d="M232 268l58 34-58 34z" fill="#ffa25c"/>
</svg>`;

/* foreground do adaptive: sem fundo, arte a 66% do canvas */
const svgForeground = (size) => `
<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="g" x1="0" y1="1" x2="0.4" y2="0">
      <stop offset="0" stop-color="#ff3a2e"/>
      <stop offset="1" stop-color="#ffa25c"/>
    </linearGradient>
  </defs>
  <g transform="translate(122 108) scale(11.4)">
    <path fill="url(#g)" d="${flamePath}"/>
    <path fill="${BG}" d="${innerPath}"/>
  </g>
  <path d="M256 250l36 21-36 21z" fill="#ffa25c"/>
</svg>`;

const svgSplash = (w, h) => `
<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
  <defs>
    <linearGradient id="g" x1="0" y1="1" x2="0.4" y2="0">
      <stop offset="0" stop-color="#ff3a2e"/><stop offset="1" stop-color="#ffa25c"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.5" cy="0.5" r="0.5">
      <stop offset="0" stop-color="#ff5a3d" stop-opacity="0.22"/>
      <stop offset="1" stop-color="#ff5a3d" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="${w}" height="${h}" fill="${BG}"/>
  <circle cx="${w / 2}" cy="${h / 2}" r="${Math.min(w, h) * 0.42}" fill="url(#glow)"/>
  <g transform="translate(${w / 2 - 96} ${h / 2 - 112}) scale(9.1)">
    <path fill="url(#g)" d="${flamePath}"/>
    <path fill="${BG}" d="${innerPath}"/>
  </g>
  <path d="M${w / 2 - 8} ${h / 2 + 22}l30 18-30 18z" fill="#ffa25c"/>
  <text x="${w / 2}" y="${h / 2 + 176}" text-anchor="middle" font-family="Helvetica,Arial,sans-serif"
        font-size="44" font-weight="800" letter-spacing="14" fill="#ffffff">BRASA</text>
</svg>`;

const DENSITIES = [
  ['mdpi', 48],
  ['hdpi', 72],
  ['xhdpi', 96],
  ['xxhdpi', 144],
  ['xxxhdpi', 192],
];

async function main() {
  /* ---- PWA ---- */
  await fs.mkdir(path.join(ROOT, 'assets'), { recursive: true });
  await sharp(Buffer.from(svgIcon(512))).png().toFile(path.join(ROOT, 'assets', 'icon-512.png'));
  await fs.writeFile(path.join(ROOT, 'assets', 'icon.svg'), svgIcon(512));

  /* ---- mipmaps ---- */
  for (const [dpi, size] of DENSITIES) {
    const dir = path.join(RES, `mipmap-${dpi}`);
    await fs.mkdir(dir, { recursive: true });

    await sharp(Buffer.from(svgIcon(size))).png().toFile(path.join(dir, 'ic_launcher.png'));
    await sharp(Buffer.from(svgIcon(size))).png().toFile(path.join(dir, 'ic_launcher_round.png'));
    await sharp(Buffer.from(svgForeground(432))).resize(size * 2).png().toFile(path.join(dir, 'ic_launcher_foreground.png'));
  }

  /* adaptive icon */
  const anydpi = path.join(RES, 'mipmap-anydpi-v26');
  await fs.mkdir(anydpi, { recursive: true });
  const adaptive = `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/ic_launcher_background" />
    <foreground android:drawable="@mipmap/ic_launcher_foreground" />
</adaptive-icon>
`;
  await fs.writeFile(path.join(anydpi, 'ic_launcher.xml'), adaptive);
  await fs.writeFile(path.join(anydpi, 'ic_launcher_round.xml'), adaptive);

  /* cores */
  const colors = `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="colorPrimary">#ff4438</color>
    <color name="colorPrimaryDark">#08080c</color>
    <color name="colorAccent">#ff8a5c</color>
</resources>
`;
  await fs.mkdir(path.join(RES, 'values'), { recursive: true });
  await fs.writeFile(path.join(RES, 'values', 'colors.xml'), colors);

  /* ---- splash ---- */
  const splashDir = path.join(RES, 'drawable');
  await fs.mkdir(splashDir, { recursive: true });
  await sharp(Buffer.from(svgSplash(1080, 1920))).png().toFile(path.join(splashDir, 'splash.png'));

  const pairs = [
    ['drawable-port-mdpi', 320, 480], ['drawable-port-hdpi', 480, 800], ['drawable-port-xhdpi', 720, 1280],
    ['drawable-port-xxhdpi', 960, 1600], ['drawable-port-xxxhdpi', 1280, 1920],
    ['drawable-land-mdpi', 480, 320], ['drawable-land-hdpi', 800, 480], ['drawable-land-xhdpi', 1280, 720],
    ['drawable-land-xxhdpi', 1600, 960], ['drawable-land-xxxhdpi', 1920, 1280],
  ];
  for (const [dir, w, h] of pairs) {
    const full = path.join(RES, dir);
    await fs.mkdir(full, { recursive: true });
    await sharp(Buffer.from(svgSplash(w, h))).png().toFile(path.join(full, 'splash.png'));
  }

  console.log('ícones e splash gerados: mipmaps, adaptive, splash, PWA');
}

main().catch((e) => { console.error(e); process.exit(1); });
