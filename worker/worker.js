/**
 * BRASA — Cloudflare Worker (camada 4/5)
 *
 * faz duas coisas:
 *   1. valida a chave de ativação (HMAC-SHA256) sem expor o segredo no APK
 *   2. encaminha /feed para a origem (teu PC via Cloudflare Tunnel, ou um host)
 *
 * deploy:
 *   1. npm i -g wrangler          (ou npx wrangler)
 *   2. wrangler login
 *   3. wrangler deploy worker.js --name brasa --compatibility-date 2026-01-01
 *   4. no painel, crie a variável de ambiente BRASA_ORIGIN com a URL da origem
 *      (ex: https://brasa-origem.exemplo.com)
 *   5. no app, troque o servidor em Perfil → Servidor? (ou no build)
 */

const KEY_SECRET_DEFAULT = 'BRASA::9f2c71e4a0d84b6e::v3';
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const UNLIMITED = 0xffff;
const EPOCH = Date.UTC(2024, 0, 1);

function b32decode(str) {
  const clean = String(str).toUpperCase().replace(/[^A-Z2-9]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];

  for (const ch of clean) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

async function validKey(raw, secret) {
  if (!raw) return false;

  const bytes = b32decode(String(raw).replace(/^brasa-?/i, ''));
  if (!bytes || bytes.length < 9) return false;

  const payload = bytes.slice(0, 6);
  const mac = bytes.slice(6, 9);

  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, payload)).slice(0, 3);

  for (let i = 0; i < 3; i++) if (mac[i] !== sig[i]) return false;

  const expiryDay = (payload[2] << 8) | payload[3];
  if (expiryDay === UNLIMITED) return true;

  return Date.now() < EPOCH + expiryDay * 86400000;
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*, x-brasa-key',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    const secret = env.BRASA_SECRET || KEY_SECRET_DEFAULT;
    const origin = env.BRASA_ORIGIN;

    if (!origin) {
      return new Response(JSON.stringify({ error: 'BRASA_ORIGIN não configurado' }), {
        status: 500,
        headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    }

    /* catálogo exige chave */
    if (url.pathname === '/feed' || url.pathname.startsWith('/data/')) {
      const license = request.headers.get('x-brasa-key') || url.searchParams.get('k') || '';
      if (!(await validKey(license, secret))) {
        return new Response(JSON.stringify({ error: 'ativação necessária' }), {
          status: 403,
          headers: { ...CORS, 'Content-Type': 'application/json' },
        });
      }
    }

    /* encaminha tudo para a origem (feed, thumbs, hls, mp4) */
    const target = new URL(url.pathname + url.search, origin);
    const upstream = await fetch(target, {
      method: request.method,
      headers: request.headers,
      body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
    });

    const headers = new Headers(upstream.headers);
    for (const [k, v] of Object.entries(CORS)) headers.set(k, v);

    return new Response(upstream.body, {
      status: upstream.status,
      headers,
    });
  },
};
