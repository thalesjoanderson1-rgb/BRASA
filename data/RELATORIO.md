# RELATÓRIO — conteúdo NOVA (xv · clube · hotperis)

Gerado em 13/12/2026 pelo agente de conteúdo.
Servidor de desenvolvimento: http://127.0.0.1:5179 (não foi reiniciado).

## 1. Contagem final por fonte

| Fonte | Catálogo | Vídeos | Gêneros | Arquivo | Tamanho |
|---|---|---:|---:|---|---:|
| xvideosputaria.com | `data/xv.json` | **12.245** | 22 | HLS (`/hls/{uuid}/playlist.m3u8`) | 9,3 MB |
| clubeadulto.net | `data/clube.json` | **12.778** | 91 | MP4 (`/mp4?p={link}`) | 7,9 MB |
| hotperisvideo.com | `data/hotperis.json` | **1.215** | 4 | HLS Bunny (`https://vz-958cce5d-ceb.b-cdn.net/{guid}/playlist.m3u8`) | 0,5 MB |
| **total** | | **26.238** | 108 | | **17,7 MB** |

O app carrega exatamente esses três arquivos (`js/app.js` → `data/xv.json`, `data/clube.json`, `data/hotperis.json`).

## 2. Taxas de falha

| Métrica | xv | clube | hotperis |
|---|---:|---:|---:|
| Vídeos no catálogo | 12.245 | 12.778 | 1.215 |
| Stream morto (marcado `dead: true`) | 14 (0,11%) | 0 | 56 (4,61%) |
| Sem duração | 14 (0,11%) | 0 | 56 (4,61%) |
| Sem capa | 0 | 0 | 0 |
| Duração > 4h | 0 | 0 | 0 |
| Título vazio | 0 | 0 | 0 |
| ID duplicado | 0 | 0 | 0 |
| `play` faltando | 0 | 0 | 0 |

Como cada taxa foi medida:

- **xv** — 12.404 posts na API WordPress; 12.248 com player `choramais`; 156 posts novos não têm player no HTML (descartados). O catálogo tem 12.245 (1 título ficou vazio após `cleanText`, 2 sem capa). Dos 12.248 streams, 12.234 respondem `#EXTM3U`; 14 retornam 404 e ficaram marcados `dead: true`.
- **clube** — 12.778 itens listados no site = 12.778 no catálogo, 100% com capa, duração e MP4 (teste via `/mp4?p=` respondeu 206 `video/mp4`).
- **hotperis** — 2.819 posts no WordPress. Apenas **1.223** usam Bunny Stream (player atual); os outros **1.596** são posts antigos com iframe `bysezejataos.com` cujo CDN (`*.sprintcdn.*`) devolve URLs assinadas com validade de 3h e host morto — não são reproduzíveis num catálogo estático. Dos 1.223 Bunny, 8 posts não têm imagem destacada e 56 vídeos foram removidos do Bunny (404) → **1.215** no catálogo, dos quais **1.159 tocam** (6/6 URLs sorteadas responderam 200 `#EXTM3U`).

> Os itens com stream morto continuam no catálogo com `dead: true` (não apaguei conteúdo sem aval). Para escondê-los no app basta filtrar `items.filter(i => !i.dead)`.

## 3. Capas

- 26.395 capas em `assets/thumbs/{xv,clube,hotperis}` — uma por item do catálogo.
- Tamanho: **601,9 MB** (xv 272,0 MB · clube 245,3 MB · hotperis 80,4 MB).
- Nenhuma passou de 200 KB: **máximo 197 KB** (xv), 100 KB (clube), 108 KB (hotperis).
- Formatos reais: xv jpeg/webp, clube webp, hotperis png (todos servidos com extensão `.jpg`, o browser identifica pelo conteúdo).
- Existem 156 `.jpg` soltos na raiz de `assets/thumbs/` (sobra de uma versão antiga do scraper, sem fonte/subpasta). Não são referenciados por nenhum catálogo e foram deixados intactos.

## 4. Espaço em disco

| Pasta | Tamanho | Observação |
|---|---:|---|
| `data/` | 30,2 MB | 3 catálogos + `index.json` + `catalog.json` legado |
| `assets/thumbs/` | 601,9 MB | 26.551 arquivos |
| `.cache/` | 28,1 MB | caches retomáveis por fonte |
| **total** | **660 MB** | |

## 5. Como atualizar tudo depois

```powershell
# scrape completo das três fontes (retoma dos caches, baixa só o que falta)
node scraper/scrape.mjs --source all --all

# regravar os três catálogos a partir dos caches, sem rede
node scraper/scrape.mjs --build

# auditoria de qualidade (contagens, capas, durações, ids)
node scraper/audit.mjs
```

- `--build` sem `--source` agora regrava **as três** fontes (antes só `xv`).
- Para refazer uma fonte: `node scraper/scrape.mjs --source hotperis --all`.
- Caches: `.cache/{fonte}/` — apagar uma pasta força o redownload daquela etapa.

## 6. Mudanças feitas no scraper

- `scraper/lib.mjs` — `saneDuration()` (descarta duração ≤ 0 ou > 4h), `titleOK()`, `dedupe()` e constante `MAX_THUMB_BYTES`.
- `scraper/sources/hotperis.mjs` — pull zone descoberta a partir de um guid já cacheado (antes dependia de um probe que falhava com 429); fallback de capa via `og:image` para posts sem imagem destacada (8 casos); detecção de stream morto (`dead.json`); build com `cleanText`, dedupe e validações.
- `scraper/sources/xv.mjs` — `phaseMeta` retomável (não sobrescreve o cache com metade das páginas), `phaseDead` (confere streams sem duração via master playlist e recupera duração de variantes alternativas), `phaseShrinkThumbs` (troca capa > 200 KB por variante menor do WordPress), build com `dead`/dedupe/validações.
- `scraper/sources/clube.mjs` — build com dedupe, `cleanText`, duração validada e contadores de descarte.
- `scraper/scrape.mjs` — `--build` sem `--source` regrava as três fontes.
- `scraper/audit.mjs` — novo script de auditoria.

## 7. Pendências conhecidas

- `data/index.json` (2,8 MB) é gerado pelo pipeline de busca do app, não pelo scraper; após esta rodada ele aponta 26.239 vídeos (1 a mais que o catálogo atual). Precisa ser regerado pelo dono desse pipeline.
- `data/catalog.json` (9,7 MB) é um catálogo legado, não usado por `js/app.js`.
- Posts antigos do hotperis (1.596, embeds `bysezejataos.com`) ficaram fora por CDN morto + token de 3h — precisariam de um proxy que renove a assinatura para serem incluídos.
