/* gera chaves vinculadas ao aparelho — uso: node tools/keygen.mjs <codigo-ou-seed> [qtd] */

import crypto from 'node:crypto';

const SECRET = 'BRASA::9f2c71e4a0d84b6e::v3';
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const UNLIMITED = 0xffff;

const b32 = (bytes) => {
  let bits = 0, value = 0, out = '';
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
};

const norm = (c) => String(c || '').toUpperCase().replace(/[^A-Z2-9]/g, '');
const deviceBytes = (code) => {
  const d = crypto.createHash('sha256').update(`brasa-code|${norm(code)}`).digest();
  return [d[0], d[1]];
};

const deviceCode = (seed) => {
  const d = crypto.createHash('sha256').update(`brasa|${seed}`).digest();
  const code = b32(d.subarray(0, 5)).slice(0, 8);
  return `${code.slice(0, 4)}-${code.slice(4)}`;
};

const device = process.argv[2];
const qty = Number(process.argv[3]) || 1;

if (!device) {
  console.error('uso: node tools/keygen.mjs <codigo-do-aparelho|seed> [quantidade]');
  process.exit(1);
}

console.log(`aparelho: ${norm(device).slice(0,4)}-${norm(device).slice(4,8) || '??'}`);

for (let i = 0; i < qty; i++) {
  const dev = deviceBytes(device);
  const payload = Buffer.from([1, 1, (UNLIMITED >> 8) & 255, UNLIMITED & 255, dev[0], dev[1]]);
  const mac = crypto.createHmac('sha256', SECRET).update(payload).digest().subarray(0, 3);
  const code = b32(Buffer.concat([payload, mac])).slice(0, 15);
  console.log(code.match(/.{1,5}/g).join('-'));
}
