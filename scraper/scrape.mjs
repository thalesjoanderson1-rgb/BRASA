#!/usr/bin/env node
/**
 * NOVA — runner de scrapers
 *
 * node scraper/scrape.mjs --source xv --all
 * node scraper/scrape.mjs --source clube --all
 * node scraper/scrape.mjs --source clube --pages 20
 * node scraper/scrape.mjs --source vazounudes --all      # site WordPress (wpgen)
 * node scraper/scrape.mjs --source all --all             # todas as fontes
 * node scraper/scrape.mjs --build            # regrava os catálogos a partir dos caches
 * node scraper/scrape.mjs --build --source xv  # regrava só um catálogo
 */

import { ensureDirs } from './lib.mjs';

const args = process.argv.slice(2);
const ALL = args.includes('--all');
const BUILD_ONLY = args.includes('--build');
const NO_DURATION = args.includes('--no-duration');

const srcArg = args.includes('--source') ? args[args.indexOf('--source') + 1] : 'xv';
const PAGES = ALL ? Infinity : (Number(args[args.indexOf('--pages') + 1]) || (args.includes('--pages') ? 1 : 3));
/* --no-detail: não busca página de post (site bloqueando) — segue com o cache */
const WITH_DETAIL = !args.includes('--no-detail');

const SOURCES = {
  xv: () => import('./sources/xv.mjs'),
  clube: () => import('./sources/clube.mjs'),
  hotperis: () => import('./sources/hotperis.mjs'),
  /* sites WordPress cobertos por um único scraper configurável */
  ...Object.fromEntries(
    ['vazounudes', 'mulherpelada', 'vazadosporno', 'famosasnuas', 'xvideospacks']
      .map((k) => [k, async () => (await import('./sources/wpgen.mjs')).source(k)]),
  ),
  /* putariaxvideos: OnlyFans / Privacy / CloseFriends (post type `video`) */
  putariaxvideos: () => import('./sources/putariaxvideos.mjs'),
  /* eromeporn: WAF bloqueia o IPv4 desta máquina e a mídia vive na CDN
   * speed.eromeporn.com — tem scraper próprio (o wpgen não resolve isso) */
  eromeporn: () => import('./sources/eromeporn.mjs'),
  /* buceteiro: REST só em /?rest_route=; player playernc → mp4 premium (hotlink) */
  buceteiro: () => import('./sources/buceteiro.mjs'),
  /* mixputaria: WP + ane-player; o mp4 exige referer do site (hotlink Cloudflare) */
  mixputaria: () => import('./sources/mixputaria.mjs'),
  /* pornobengala: player fora do HTML — `window.initials` + CDN montado à mão */
  pornobengala: () => import('./sources/pornobengala.mjs'),
  /* xamadores: play vem no REST e o CDN só aceita a origem do site (probe próprio) */
  xamadores: () => import('./sources/xamadores.mjs'),
  /* xsafadas: MP4 inteiro no host próprio (hotlink protection por Referer) */
  xsafadas: () => import('./sources/xsafadas.mjs'),
  /* KVS nativo */
  xvideosonly: () => import('./sources/xvideosonly.mjs'),
  tubepussy: () => import('./sources/tubepussy.mjs'),
  /* fansporno: OnlyFans / Privacy BR — HLS assinado resolvido no proxy local do app */
  fansporno: () => import('./sources/fansporno.mjs'),
};

async function main() {
  await ensureDirs();

  const names = srcArg === 'all' || (BUILD_ONLY && !args.includes('--source'))
    ? Object.keys(SOURCES)
    : [srcArg];
  if (!names.every((n) => SOURCES[n])) {
    console.error(`fonte desconhecida: ${srcArg} (use ${Object.keys(SOURCES).join(', ')} ou all)`);
    process.exit(1);
  }

  const t0 = Date.now();
  for (const name of names) {
    console.log(`\n── ${name} ──`);
    const mod = await SOURCES[name]();

    if (BUILD_ONLY) {
      try {
        await mod.build();
      } catch (e) {
        console.log(`  sem cache pra regravar: ${e.message}`);
      }
    } else {
      console.log(`scrape ${mod.label} ${ALL ? '(completo)' : `(${PAGES} páginas)`}`);
      await mod.run({ pages: PAGES, withDuration: !NO_DURATION, withDetail: WITH_DETAIL });
    }
  }
  console.log(`\n  tempo total: ${Math.round((Date.now() - t0) / 60000)} min`);
}

main().catch((e) => {
  console.error('\nfalhou:', e);
  process.exit(1);
});
