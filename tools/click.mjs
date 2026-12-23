#!/usr/bin/env node
/* clique confiável via CDP (Input.dispatchMouseEvent). uso: node tools/click.mjs X Y */

import net from 'node:net';
import crypto from 'node:crypto';

const x = Number(process.argv[2]) || 0;
const y = Number(process.argv[3]) || 0;

const targets = await (await fetch('http://127.0.0.1:9222/json')).json();
const page = targets.find((t) => t.type === 'page');
if (!page) { console.error('sem página'); process.exit(1); }

const path = new URL(page.webSocketDebuggerUrl).pathname;
const key = crypto.randomBytes(16).toString('base64');
const sock = net.connect(9222, '127.0.0.1');

let buf = Buffer.alloc(0);
let handshook = false;
let id = 1;

const frame = (text) => {
  const payload = Buffer.from(text);
  const mask = crypto.randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.alloc(6); header[0] = 0x81; header[1] = 0x80 | payload.length; mask.copy(header, 2);
  } else {
    header = Buffer.alloc(8); header[0] = 0x81; header[1] = 0x80 | 126; header.writeUInt16BE(payload.length, 2); mask.copy(header, 4);
  }
  const out = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) out[i] = payload[i] ^ mask[i % 4];
  return Buffer.concat([header, out]);
};

const send = (method, params) => sock.write(frame(JSON.stringify({ id: id++, method, params })));

sock.on('connect', () => {
  sock.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:9222\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
});

sock.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  if (!handshook) {
    const i = buf.indexOf('\r\n\r\n');
    if (i < 0) return;
    handshook = true;
    buf = buf.subarray(i + 4);

    send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
    setTimeout(() => send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }), 60);
    setTimeout(() => send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }), 120);
    setTimeout(() => { console.log(`clicou ${x},${y}`); process.exit(0); }, 500);
  }
});

setTimeout(() => process.exit(1), 15000);
