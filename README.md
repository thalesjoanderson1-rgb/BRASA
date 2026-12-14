# NOVA — app de celular (VOD)

REA aplicado em **xvideosputaria.com**: catálogo real, thumbs baixadas, streams HLS extraídos
e player tocando dentro do app.

```
vod-app-mobile/
├─ index.html            moldura de celular (390×844) no desktop, tela cheia no celular
├─ css/app.css
├─ js/app.js             UI + player HLS + gestos
├─ js/vendor/hls.min.js  hls.js 1.5.17 (local, sem CDN)
├─ data/catalog.json     ← gerado pelo scraper
├─ assets/thumbs/*.jpg   ← baixadas pelo scraper
├─ scraper/scrape.mjs    REA: WP REST + probe de HLS
├─ server.mjs            estático + proxy HLS
├─ sw.js                 service worker (shell + thumbs)
└─ manifest.webmanifest  instalável como app
```

## rodar

```bash
node server.mjs
# abre http://127.0.0.1:5179
```

No celular: mesma rede, `http://IP-DO-PC:5179` — ou instala como app pelo menu do Chrome
("Adicionar à tela inicial"). O manifest + service worker já estão prontos.

## atualizar catálogo

```bash
node scraper/scrape.mjs --pages 10      # 1000 vídeos
node scraper/scrape.mjs --no-duration   # pula a medição de duração (rápido)
```

Durações ficam em `.cache/durations.json` e não são re-medidas.

## como o REA funciona

| etapa | endpoint | o que sai |
|---|---|---|
| listagem | `GET /wp-json/wp/v2/posts?per_page=100&page=N&_embed=1` | id, título, sinopse, data, link, thumb, categorias, tags, modelos |
| stream | `GET {link}` → regex `video-player-d.php?id=UUID` | UUID do vídeo (o HTML da página, não a API) |
| duração | `GET choramais.com/hls/{UUID}/playlist.m3u8` → variant → soma de `#EXTINF` | segundos exatos |
| thumb | download da imagem `source_url` | `assets/thumbs/{id}.jpg` |

## por que tem proxy

O upstream exige `Referer: xvideosputaria.com` e **não manda CORS** — então o navegador não
consegue ler a playlist direto. `server.mjs` faz:

```
/hls/{uuid}/playlist.m3u8  →  https://choramais.com/hls/{uuid}/playlist.m3u8
                                (com Referer + UA, resposta com ACAO: *)
```

Os segmentos (`480p/video0.ts`) seguem o mesmo caminho relativo, então o proxy repassa tudo
sem reescrever playlist.

## player

- hls.js local, MSE; fallback nativo (`video.src`) quando o browser tem suporte
- retoma de onde parou (`localStorage` → `nova.progress`)
- 2 toques na lateral: ±10s (esquerda/direita)
- arrastar sobre a barra: seek contínuo
- arrastar para baixo: fecha
- toque simples: mostra/esconde controles
- setas/`←` `→`, `Espaço`, `Esc` no desktop

## interface

- Início: hero rotativo, continuar assistindo, novos, pornô longo e 6 rows por categoria
- Buscar: chips de categoria + busca em título, sinopse, modelos e tags
- Minha lista: salvar por toque longo no card ou pelo botão no sheet
- Perfil: contadores, limpar histórico, rebuscar catálogo
- Cards 16:9 com duração, barra de progresso e gênero

## notas

- 100% local: nada sai do seu PC além das requisições ao site de origem.
- catálogo é snapshot; o site é WordPress, então o mesmo pipeline aguenta os 12.4k posts.
- sem dependência de npm — só Node 18+ (fetch nativo).
