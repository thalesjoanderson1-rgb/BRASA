#!/usr/bin/env node
/**
 * NOVA server — estático + proxies de mídia
 *
 *   /hls/{uuid}/...   → choramais.com (HLS do xvideosputaria)
 *   /mp4?p={link}     → clubeadulto.net (MP4 com token, resolve a cada 10 min)
 *
 * o navegador nunca precisa de CORS, Referer ou token: o proxy resolve.
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 5179;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const XV_SITE = 'https://xvideosputaria.com/';
const CLUBE_SITE = 'https://clubeadulto.net/';
const HLS_UPSTREAM = 'https://choramais.com/hls';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts': 'video/mp2t',
  '.mp4': 'video/mp4',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_SEG = /^[A-Za-z0-9._-]+$/;

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*, x-brasa-key');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, Content-Type');
}

/* ---------- HLS ---------- */

async function proxyHls(req, res, urlPath) {
  const parts = urlPath.replace(/^\/hls\//, '').split('/');
  const uuid = parts.shift();
  if (!UUID.test(uuid)) { res.writeHead(400).end('bad id'); return; }
  if (!parts.length || !parts.every((p) => SAFE_SEG.test(p) || p === '')) {
    res.writeHead(400).end('bad path');
    return;
  }

  try {
    const r = await fetch(`${HLS_UPSTREAM}/${uuid}/${parts.join('/')}`, {
      headers: { 'user-agent': UA, referer: XV_SITE, origin: 'https://xxx.choramais.com' },
    });
    if (!r.ok) { res.writeHead(r.status).end('upstream ' + r.status); return; }

    const ext = path.extname(parts[parts.length - 1] || '');
    cors(res);
    res.setHeader('Content-Type', r.headers.get('content-type') || MIME[ext] || 'application/octet-stream');
    const len = r.headers.get('content-length');
    if (len) res.setHeader('Content-Length', len);
    res.setHeader('Cache-Control', ext === '.m3u8' ? 'no-cache' : 'public, max-age=3600');
    res.writeHead(200);
    Readable.fromWeb(r.body).pipe(res);
  } catch (e) {
    res.writeHead(502).end('proxy error: ' + e.message);
  }
}

/* ---------- curl (cloudflare bloqueia TLS do undici nesses hosts) ---------- */

import { execFile } from 'node:child_process';
import os from 'node:os';

let tmpSeq = 0;

function curlRun(url, { referer, jar, range, method = 'GET' } = {}) {
  const id = `${process.pid}-${++tmpSeq}`;
  const headFile = path.join(os.tmpdir(), `nova-h-${id}.txt`);
  const bodyFile = path.join(os.tmpdir(), `nova-b-${id}.bin`);

  const args = [
    '-sS', '-L', '--max-time', '30',
    '-A', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    '-H', 'Accept-Language: pt-BR,pt;q=0.9,en;q=0.8',
    '-D', headFile, '-o', bodyFile,
  ];
  if (referer) args.push('-e', referer);
  if (jar) args.push('-b', jar, '-c', jar);
  if (range) args.push('-H', `Range: ${range}`);
  if (method === 'HEAD') args.push('-I');
  args.push(url);

  return new Promise((resolve) => {
    execFile('curl.exe', args, { maxBuffer: 1024 * 1024 }, () => {
      let raw = '';
      try { raw = fs.readFileSync(headFile, 'utf8'); } catch { /* sem headers */ }
      fs.promises.unlink(headFile).catch(() => {});

      const blocks = raw.split(/\r?\n\r?\n/).filter(Boolean);
      const last = blocks[blocks.length - 1] || '';
      const lines = last.split(/\r?\n/);
      const status = Number((/HTTP\/[\d.]+\s+(\d+)/.exec(lines[0] || '') || [])[1]) || 0;
      const headers = {};
      for (const line of lines.slice(1)) {
        const i = line.indexOf(':');
        if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      }

      let body = Buffer.alloc(0);
      try { body = fs.readFileSync(bodyFile); } catch { /* vazio */ }
      fs.promises.unlink(bodyFile).catch(() => {});

      resolve({ status, headers, body });
    });
  });
}



const tokenCache = new Map();
const TOKEN_TTL = 10 * 60 * 1000;

function extractVideoUrl(html) {
  const flat = html.replace(/\\\//g, '/');

  // o player declara a fonte principal assim; os outros get_file são previews/alt
  const direct = /video_url\s*:\s*['"]([^'"]+\.mp4[^'"]*)['"]/.exec(flat)?.[1];
  if (direct) return direct;

  /* JSON-LD (mixputaria e afins) */
  const ld = /"contentUrl"\s*:\s*"([^"]+\.mp4[^"]*)"/.exec(flat)?.[1];
  if (ld) return ld.replace(/\\\//g, '/');

  const urls = [...new Set([...flat.matchAll(/https:\/\/[a-z0-9.-]+\/get_file\/[^"'\s<>\\]+/g)].map((m) => m[0]))]
    .filter((u) => !/_preview|_vpreview/i.test(u) && !/download=true/i.test(u) && /\.mp4/.test(u));

  urls.sort((a, b) => b.length - a.length);
  return urls[0] || null;
}

async function resolveClubePlay(pageUrl) {
  const hit = tokenCache.get(pageUrl);
  if (hit && Date.now() - hit.ts < TOKEN_TTL) return hit.url;

  const origin = new URL(pageUrl).origin + '/';
  const ua = /tubepussy\.org$/.test(new URL(pageUrl).host) ? 'Mozilla/5.0 Chrome/126.0' : UA;
  const r = await fetch(pageUrl, { headers: { 'user-agent': ua, referer: origin } });
  if (!r.ok) return null;
  const url = extractVideoUrl(await r.text());
  if (!url) return null;
  tokenCache.set(pageUrl, { url, ts: Date.now() });
  return url;
}

async function proxyMp4(req, res, query) {
  const pageUrl = query.get('p');
  const allowed = /^https:\/\/(clubeadulto\.net|tubepussy\.org|xvideosonly\.com|www\.mixputaria\.com)\/[^\s]+$/;
  if (!pageUrl || !allowed.test(pageUrl)) {
    res.writeHead(400).end('bad url');
    return;
  }

  const host = new URL(pageUrl).host;

  /* esses dois exigem TLS de browser + cookie de sessão: vai de curl */
  if (/xvideosonly\.com$|tubepussy\.org$/.test(host)) {
    const jar = path.join(os.tmpdir(), `nova-jar-${process.pid}-${++tmpSeq}.txt`);

    try {
      const page = await curlRun(pageUrl, { referer: new URL(pageUrl).origin + '/', jar });
      if (!page.status || !page.body.length) { res.writeHead(502).end('sem página'); return; }

      const target = extractVideoUrl(page.body.toString('utf8'));
      if (!target) { res.writeHead(404).end('sem fonte'); return; }

      const media = await curlRun(target, { referer: pageUrl, jar, range: req.headers.range });
      if (media.status !== 200 && media.status !== 206) {
        res.writeHead(media.status || 502).end('upstream ' + media.status);
        return;
      }

      cors(res);
      res.setHeader('Content-Type', (media.headers['content-type'] || '').startsWith('video') ? media.headers['content-type'] : 'video/mp4');
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'public, max-age=600');
      for (const h of ['content-length', 'content-range']) {
        if (media.headers[h]) res.setHeader(h, media.headers[h]);
      }
      res.writeHead(media.status);
      res.end(media.body);
    } catch (e) {
      res.writeHead(502).end('proxy error: ' + e.message);
    } finally {
      fs.promises.unlink(jar).catch(() => {});
    }
    return;
  }

  try {
    let target = await resolveClubePlay(pageUrl);
    if (!target) { res.writeHead(404).end('sem fonte'); return; }

    const headers = { 'user-agent': UA, referer: new URL(pageUrl).origin + '/', accept: '*/*' };
    if (req.headers.range) headers.range = req.headers.range;

    let r = await fetch(target, { headers });

    if ((r.status === 403 || r.status === 404 || r.status === 410)) {
      tokenCache.delete(pageUrl);
      const fresh = await resolveClubePlay(pageUrl);
      if (fresh && fresh !== target) {
        target = fresh;
        r = await fetch(target, { headers });
      }
    }

    if (!r.ok && r.status !== 206) { res.writeHead(r.status).end('upstream ' + r.status); return; }

    cors(res);
    res.setHeader('Content-Type', (r.headers.get('content-type') || '').startsWith('video') ? r.headers.get('content-type') : 'video/mp4');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=600');

    for (const h of ['content-length', 'content-range']) {
      const v = r.headers.get(h);
      if (v) res.setHeader(h, v);
    }

    res.writeHead(r.status);
    if (req.method === 'HEAD') { res.end(); return; }
    Readable.fromWeb(r.body).pipe(res);

    res.on('close', () => { try { Readable.fromWeb(r.body).destroy?.(); } catch { /* noop */ } });
  } catch (e) {
    res.writeHead(502).end('proxy error: ' + e.message);
  }
}

/* ---------- proxy genérico com referer por host ---------- */

const PX_HOSTS = {
  'videos.xsafadas.net': 'https://www.xsafadas.net/',
  'videos.mixputaria.com': 'https://www.mixputaria.com/',
  'vazouxx.com': 'https://xamadores.com/',
  'www.vazouxx.com': 'https://xamadores.com/',
  'premium.playernc.com': 'https://playernc.com/',
};

async function proxyPx(req, res, urlPath) {
  const rest = urlPath.replace(/^\/px\//, '');
  const slash = rest.indexOf('/');
  if (slash < 0) { res.writeHead(400).end('bad path'); return; }

  const host = rest.slice(0, slash);
  const file = rest.slice(slash + 1);
  const referer = PX_HOSTS[host];
  if (!referer || !/^[A-Za-z0-9._\-\/]+$/.test(file)) { res.writeHead(400).end('bad host'); return; }

  try {
    const headers = { 'user-agent': UA, referer, origin: referer.replace(/\/$/, '') };
    if (req.headers.range) headers.range = req.headers.range;

    const r = await fetch(`https://${host}/${file}`, { headers });
    if (!r.ok && r.status !== 206) { res.writeHead(r.status).end('upstream ' + r.status); return; }

    const ext = path.extname(file.split('?')[0]);
    cors(res);
    res.setHeader('Content-Type', r.headers.get('content-type') || MIME[ext] || 'application/octet-stream');
    for (const h of ['content-length', 'content-range']) {
      const v = r.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    res.setHeader('Cache-Control', ext === '.m3u8' ? 'no-cache' : 'public, max-age=3600');
    res.writeHead(r.status);
    Readable.fromWeb(r.body).pipe(res);
  } catch (e) {
    res.writeHead(502).end('proxy error: ' + e.message);
  }
}



async function proxyVazouxx(req, res, urlPath) {
  const rest = urlPath.replace(/^\/vazouxx\//, '');
  if (!rest || !/^[A-Za-z0-9._\-\/]+$/.test(rest)) { res.writeHead(400).end('bad path'); return; }

  try {
    const headers = {
      'user-agent': UA,
      referer: 'https://xamadores.com/',
      origin: 'https://xamadores.com',
    };
    if (req.headers.range) headers.range = req.headers.range;

    const r = await fetch(`https://vazouxx.com/${rest}`, { headers });
    if (!r.ok && r.status !== 206) { res.writeHead(r.status).end('upstream ' + r.status); return; }

    const ext = path.extname(rest.split('?')[0]);
    cors(res);
    res.setHeader('Content-Type', r.headers.get('content-type') || MIME[ext] || 'application/octet-stream');
    for (const h of ['content-length', 'content-range']) {
      const v = r.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    res.setHeader('Cache-Control', ext === '.m3u8' ? 'no-cache' : 'public, max-age=3600');
    res.writeHead(r.status);
    Readable.fromWeb(r.body).pipe(res);
  } catch (e) {
    res.writeHead(502).end('proxy error: ' + e.message);
  }
}



/* ---------- autenticação por chave ---------- */

import crypto from 'node:crypto';

const KEY_SECRET = 'BRASA::9f2c71e4a0d84b6e::v3';
const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const UNLIMITED_DAY = 0xffff;
const KEY_EPOCH = Date.UTC(2024, 0, 1);

function b32decodeKey(str) {
  const clean = String(str).toUpperCase().replace(/[^A-Z2-9]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];

  for (const ch of clean) {
    const idx = KEY_ALPHABET.indexOf(ch);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function validKey(raw) {
  if (!raw) return false;
  const bytes = b32decodeKey(String(raw).replace(/^brasa-?/i, ''));
  if (!bytes || bytes.length < 9) return false;

  const payload = bytes.subarray(0, 6);
  const mac = bytes.subarray(6, 9);
  const expect = crypto.createHmac('sha256', KEY_SECRET).update(payload).digest().subarray(0, 3);

  for (let i = 0; i < 3; i++) if (mac[i] !== expect[i]) return false;

  const expiryDay = (payload[2] << 8) | payload[3];
  if (expiryDay === UNLIMITED_DAY) return true;

  return Date.now() < KEY_EPOCH + expiryDay * 86400000;
}

const feedCache = new Map(); // key -> { mtime, items }

async function catalogSlice(key, offset, limit) {
  const file = path.join(ROOT, 'data', `${key}.json`);
  let stat;
  try { stat = await fsp.stat(file); } catch { return null; }

  let entry = feedCache.get(key);
  if (!entry || entry.mtime !== stat.mtimeMs) {
    const json = JSON.parse(await fsp.readFile(file, 'utf8'));
    entry = { mtime: stat.mtimeMs, items: Array.isArray(json.items) ? json.items : [] };
    feedCache.set(key, entry);
  }

  const total = entry.items.length;
  const from = Math.max(0, Math.min(offset, total));
  const to = Math.max(from, Math.min(offset + limit, total));
  return { total, offset: from, items: entry.items.slice(from, to) };
}



const INCESTO_EMBED = 'https://videos.xvideosincesto.com/embed';

function stripAds(html) {
  return html
    /* configuração de anúncio (preroll, overlay, vast) */
    .replace(/adv_[a-z0-9_]+\s*:\s*'[^']*'\s*,?/gi, '')
    .replace(/adv_[a-z0-9_]+\s*:\s*"[^"]*"\s*,?/gi, '')
    .replace(/https?:\/\/[^"'\s<>]*\/(?:vast|vpaid)[^"'\s<>]*/gi, '')
    .replace(/<script[^>]+src="[^"]*(?:ad-provider|magsrv|pemsrv|exoclick|juicyads)[^"]*"[^>]*><\/script>/gi, '')
    .replace(/<iframe[^>]+src="[^"]*(?:ads?|promo)[^"]*"[^>]*><\/iframe>/gi, '');
}

async function proxyEmbed(req, res, id) {
  if (!/^\d{1,10}$/.test(id)) { res.writeHead(400).end('bad id'); return; }

  try {
    const r = await fetch(`${INCESTO_EMBED}/${id}`, {
      headers: { 'user-agent': UA, referer: 'https://www.xvideosincesto.com/' },
    });
    if (!r.ok) { res.writeHead(r.status).end('upstream ' + r.status); return; }

    let html = stripAds(await r.text());

    /* o player resolve licença/mídia em caminhos relativos: manda tudo pro domínio deles */
    if (!/<base /i.test(html)) {
      html = html.replace(/<head[^>]*>/i, (m) => `${m}\n<base href="https://videos.xvideosincesto.com/">`);
    }

    cors(res);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.writeHead(200).end(html);
  } catch (e) {
    res.writeHead(502).end('proxy error: ' + e.message);
  }
}



const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = decodeURIComponent(url.pathname);

  if (req.method === 'OPTIONS') {
    cors(res);
    res.writeHead(204).end();
    return;
  }

  if (pathname === '/ping') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
    res.end(JSON.stringify({ app: 'brasa', port: PORT, at: Date.now() }));
    return;
  }

  if (pathname === '/feed') {
    const key = url.searchParams.get('src') || '';
    const offset = Number(url.searchParams.get('offset')) || 0;
    const limit = Math.min(2000, Math.max(1, Number(url.searchParams.get('limit')) || 200));

    if (!/^[a-z0-9_-]{1,24}$/i.test(key)) { res.writeHead(400).end('bad src'); return; }

    /* catálogo exige chave de ativação válida */
    const license = req.headers['x-brasa-key'] || url.searchParams.get('k') || '';
    if (!validKey(license)) {
      cors(res);
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'ativação necessária' }));
      return;
    }

    const slice = await catalogSlice(key, offset, limit);
    if (!slice) { res.writeHead(404).end('sem catálogo'); return; }

    cors(res);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.writeHead(200).end(JSON.stringify(slice));
    return;
  }

  if (pathname.startsWith('/hls/')) return proxyHls(req, res, pathname);
  if (pathname.startsWith('/px/')) return proxyPx(req, res, pathname);
  if (pathname.startsWith('/vazouxx/')) return proxyVazouxx(req, res, pathname);
  if (pathname === '/mp4') return proxyMp4(req, res, url.searchParams);
  if (pathname.startsWith('/embed/')) return proxyEmbed(req, res, pathname.split('/')[2] || '');

  const rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.join(ROOT, path.normalize(rel).replace(/^([/\\])+/, ''));

  if (!file.startsWith(ROOT)) { res.writeHead(403).end('forbidden'); return; }

  try {
    const stat = await fsp.stat(file);
    if (stat.isDirectory()) { res.writeHead(404).end('not found'); return; }
    const ext = path.extname(file).toLowerCase();
    res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
    res.setHeader('Cache-Control', ['.js', '.mjs', '.css', '.html', '.json'].includes(ext) ? 'no-store' : 'public, max-age=300');
    cors(res);
    res.writeHead(200);
    fs.createReadStream(file).pipe(res);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('404');
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`NOVA → http://127.0.0.1:${PORT}`);
  console.log('proxy: /hls/{uuid}/playlist.m3u8 · /mp4?p={link}');
});
