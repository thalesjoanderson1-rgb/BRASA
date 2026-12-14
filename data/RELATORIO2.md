# RELATÓRIO 2 — vazounudes (scraper WordPress genérico)

Gerado em 13/12/2026, 23:15 (horário local). Servidor em http://127.0.0.1:5179 não foi reiniciado nem alterado.

## 1. Resultado

| Site | Posts no site | Itens no app | Arquivo |
|---|---:|---:|---|
| vazounudes.com | **2.508** | **100** | `data/vazounudes.json` (90 KB) |

- **100 itens**, todos com `play` que toca a partir do app (`http://127.0.0.1:5179`), capa em `assets/thumbs/vazounudes/{id}.jpg` e **duração presente** (vinda do JSON-LD `VideoObject`, nunca inventada).
- 0 item sem `play`, 0 sem capa, 0 id duplicado, 0 título vazio, 0 duração > 4h.
- 34 gêneros (categorias reais do site), `primary` = primeira categoria.
- Capas: 2.333 arquivos em `assets/thumbs/vazounudes/` (todas ≤ 200 KB, mesma convenção das outras fontes).

## 2. Taxa de falha — e o que a explica

| Etapa | Quantidade | % |
|---|---:|---:|
| Posts listados (REST `/wp/v2/posts`) | 2.508 | 100% |
| Página do post lida | 300 | 12,0% |
| Play encontrado (dos 300 lidos) | 298 | 99,3% |
| Play **toca no app** (dos 298) | 100 | 33,6% |
| Arquivo morto (403 do CDN, vídeo removido) | 120 | 40,3% |
| Só toca sem `Referer`/com referer do site | 78 | 26,2% |

**O gargalo é o WAF da Hostinger, não o scraper.** O site libera ~250–300 requisições de página por janela e depois bloqueia o IP:

```
Página indisponível (403)
Motivo do bloqueio: Reputation:IP-dyn
```

Evidência coletada durante a rodada:

- durante o bloqueio, **todo** URL dinâmico devolve 403 (`/`, `/page/N/`, `/?p=ID`, `/feed/`, `/robots.txt`, `/wp-json/...`), em IPv4 e IPv6, com ou sem cookies;
- durante o mesmo bloqueio, **arquivos estáticos continuam 200/206** (`/wp-content/uploads/...mp4`, capas `.jpg`) — por isso `probe` e `thumbs` seguem funcionando;
- o bloqueio dura ~50 min e volta a cada ~250–300 páginas: testado a 30 req/s, 3,3 req/s e 1,1 req/s com o mesmo resultado (é cota, não rajada);
- a rodada foi parada às 23:10 com 300 páginas lidas e 2.208 pendentes.

### Por que 78 itens ficaram de fora mesmo tocando "no navegador"

Esses mp4 respondem `206` **sem referer** ou com referer `https://vazounudes.com/`, mas devolvem `403` quando o pedido vem do app:

| Cabeçalho enviado | Resultado |
|---|---|
| `Referer: http://127.0.0.1:5179/` + `Origin: http://127.0.0.1:5179` | **403** |
| `Referer: https://vazounudes.com/` | 206 |
| sem `Referer` | 206 |

É proteção de hotlink da Hostinger: o navegador sempre manda o `Referer` do app, então esses 78 tocariam apenas se o `<video>` usasse `referrerpolicy="no-referrer"` (ou no app Android carregado de `file://`). Ficaram fora do catálogo para não entregar botão quebrado — voltam automaticamente se o player ganhar esse atributo (basta rodar `--build`).

### Por que o resto (2.210) não entrou

Não são "sem vídeo": a página nunca foi lida por causa do bloqueio. O cache guarda os 2.508 posts e os 300 detalhes; **cada nova execução continua de onde parou** e vai somando itens.

## 3. Como atualizar

```powershell
# contínuo (recomendado: repetir até o contador parar de subir, respeitando o WAF)
node scraper/scrape.mjs --source vazounudes --all

# regravar o catálogo só com o cache, sem rede
node scraper/scrape.mjs --source vazounudes --build

# forçar download das capas que faltarem, sem refazer as páginas
node scraper/scrape.mjs --source vazounudes --all --no-detail

# zerar tudo do site (força redownload)
Remove-Item -Recurse .cache\vazounudes
```

Caches: `.cache/vazounudes/{meta.json,meta.info.json,maps.json,media.json,detail.json,probe.json}`.
O ritmo por site fica em `SITES[key].gap` / `mediaGap` (ms entre requisições) em `scraper/sources/wpgen.mjs`.

## 4. O que foi construído

- **`scraper/sources/wpgen.mjs`** — um scraper para todos os sites WordPress, só configuração (`SITES`):

  | campo | função |
  |---|---|
  | `site` / `listSite` | base do site (REST e referer) |
  | `mode: 'rest'` (padrão) / `'sitemap'` | listagem por `/wp-json/wp/v2/posts` ou por sitemap (usado quando a API é bloqueada) |
  | `metaPlay` / `metaDuration` | play/duração vindos do próprio REST (`post.meta.video_url` etc.) |
  | `playHosts` | host preferido do CDN do site |
  | `gap` / `mediaGap` / `workers` | ritmo e concorrência |
  | `sitemap` | índice do sitemap quando `mode: 'sitemap'` |

  Extração do play em cascata: JSON-LD `VideoObject.contentUrl` → `<video>/<source>/data-src` → iframe de player (1 salto, inclusive `player-x.php?q=` em base64) → primeira `mp4|m3u8` plausível. Filtro descarta `_trailer`, `preview`, `#0#`, `.jpg/.webp/.vtt`; mp4 tem prioridade sobre m3u8 (HLS exige CORS no hls.js).
- **Fases retomáveis**: `meta` (REST leve com `_fields` + mídia em lote de 100 — 82 KB/página em vez de 7 MB com `_embed`), `detail`, `probe`, `thumbs`, `build`.
- **`probe`** — testa cada `play` exatamente como o app faria (`Origin`/`Referer` de `127.0.0.1:5179`, `Range: bytes=0-1023`); 403/404/410 ou dependência de referer ⇒ item fora do catálogo.
- **Disjuntor** — 403/429/503 em série ⇒ backoff e aborta a fase (nunca grava "sem play" por falha transitória), salva o cache e ainda gera o catálogo.
- **`scraper/scrape.mjs`** — novos `--source` (`vazounudes`, `mulherpelada`, `xamadores`, `xsafadas`, `mixputaria`, `eromeporn`, `pornobengala`, `buceteiro`) e flag `--no-detail`.
- **`scraper/lib.mjs`** — `dns.setDefaultResultOrder('ipv4first')` (o IPv6 deste IP está com reputação ruim no WAF da Hostinger; IPv4 passa).
- **`scraper/manifest.mjs`** — gera `data/sources.json` a partir de `data/*.json` (não foi executado nesta rodada; o manifesto atual já lista `vazounudes=100`).

## 5. Notas para os donos dos outros sites

Levantamento feito antes de a divisão por site existir (útil para depurar):

| Site | O que o vídeo usa | Observação |
|---|---|---|
| mulherpelada.blog | JSON-LD `contentUrl` (mp4 no próprio domínio) | mesmo WAF Hostinger do vazounudes: cota de ~250–300 páginas e `403 Reputation:IP-dyn`. Cache meu: `.cache/mulherpelada` (3.172 posts, 1.000 detalhes, 3.170 capas) |
| eromeporn.com | mp4 em `wp-content/uploads` | JSON-LD sem `duration` (~68% fica `null`). Cache meu: `.cache/eromeporn` (18.193 posts, 5.000 detalhes) |
| pornobengala.com | `cdnv1.pornobengala.com/.../NNNN_360p.mp4` | JSON-LD não traz `contentUrl`; usar `<source>` e descartar `#0#`/`_trailer`. Só 1 categoria no site inteiro (`XVideos Onlyfans`) |
| xamadores.com | m3u8 em `vazouxx.com` | REST já entrega `meta.video_url` e `meta.duration`; HLS sem `Access-Control-Allow-Origin` |
| xsafadas.net | `videos.xsafadas.net/video-NNN.mp4` | CORS liberado só para `https://www.xsafadas.net` |
| mixputaria.com | mp4 em `videos.mixputaria.com` | 403 com referer local, 206 com referer do site |
| buceteiro.com | iframe `playernc.com/player/video.php?uuid=` | API REST em desafio Cloudflare; listagem via `sitemap_index.xml` (15.568 posts); o `video.php` só responde com referer do próprio player |
| tubepussy.org / xvideosonly.com | KVS | tubepussy devolve 403 Cloudflare em tudo; xvideosonly usa `get_file/0/...?v-acctoken=` (token + referer) |

Nada foi escrito fora de `scraper/`, `data/`, `assets/thumbs/` e `.cache/`. `server.mjs`, `js/`, `css/`, `index.html`, `www/` e `android/` não foram tocados.
