#!/usr/bin/env node
/* cliente CDP mínimo (sem dependências) — avalia JS dentro do WebView do APK
   uso: node tools/cdp.mjs "expressão"  */

import net from 'node:net';
import crypto from 'node:crypto';

const PORT = 9222;
let expr = process.argv[2] || '1+1';
if (expr.startsWith('@')) expr = (await import('node:fs')).readFileSync(expr.slice(1), 'utf8');

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = targets.find((t) => t.type === 'page');
if (!page) { console.error('sem página'); process.exit(1); }

const path = new URL(page.webSocketDebuggerUrl).pathname;
const key = crypto.randomBytes(16).toString('base64');

const sock = net.connect(PORT, '127.0.0.1');
let buffer = Buffer.alloc(0);
let handshook = false;
const pending = new Map();
let nextId = 1;

function frame(text) {
  const payload = Buffer.from(text);
  const mask = crypto.randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x81;
    header[1] = 0x80 | payload.length;
    mask.copy(header, 2);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
  return Buffer.concat([header, masked]);
}

function parse(buf) {
  if (buf.length < 2) return null;
  const len0 = buf[1] & 0x7f;
  let offset = 2;
  let len = len0;
  if (len0 === 126) { if (buf.length < 4) return null; len = buf.readUInt16BE(2); offset = 4; }
  else if (len0 === 127) { if (buf.length < 10) return null; len = Number(buf.readBigUInt64BE(2)); offset = 10; }
  if (buf.length < offset + len) return null;
  const payload = buf.subarray(offset, offset + len);
  return { payload, rest: buf.subarray(offset + len) };
}

sock.on('connect', () => {
  sock.write(
    `GET ${path} HTTP/1.1\r\n` +
    `Host: 127.0.0.1:${PORT}\r\n` +
    'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
  );
});

sock.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);

  if (!handshook) {
    const idx = buffer.indexOf('\r\n\r\n');
    if (idx < 0) return;
    handshook = true;
    buffer = buffer.subarray(idx + 4);
    send('Runtime.enable');
    send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    return;
  }

  for (;;) {
    const res = parse(buffer);
    if (!res) break;
    buffer = res.rest;
    try {
      const msg = JSON.parse(res.payload.toString());
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    } catch { /* ignora */ }
  }
});

function send(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    sock.write(frame(JSON.stringify({ id, method, params })));
  }).then((msg) => {
    if (method === 'Runtime.evaluate') {
      const r = msg.result?.result;
      if (r?.subtype === 'error' || msg.result?.exceptionDetails) {
        console.log('ERRO:', msg.result?.exceptionDetails?.exception?.description || r?.description);
      } else {
        console.log(typeof r?.value === 'string' ? r.value : JSON.stringify(r?.value ?? msg.result));
      }
      sock.end();
      process.exit(0);
    }
  });
}

setTimeout(() => { console.error('timeout'); process.exit(1); }, 90000);
