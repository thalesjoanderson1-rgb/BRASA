/* BRASA — chaves vinculadas ao aparelho (mesmo modelo do NyxTV)
   payload 6 bytes: [ver][telas][expHi][expLo][devA][devB] + MAC 3 bytes = 9 bytes → 15 chars
   a chave só valida no aparelho cujo código gerou os bytes dev */

const KEY_SECRET = 'BRASA::9f2c71e4a0d84b6e::v3';
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const UNLIMITED = 0xffff;
const EPOCH = Date.UTC(2024, 0, 1);

const b32encode = (bytes) => {
  let bits = 0, value = 0, out = '';
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
};

const b32decode = (str) => {
  const clean = String(str).toUpperCase().replace(/[^A-Z2-9]/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) return null;
    value = (value << 5) | idx; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Uint8Array.from(out);
};

const sha = async (text) => {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return new Uint8Array(buf);
};

const hmac = async (payload) => {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(KEY_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, payload);
  return new Uint8Array(sig).slice(0, 3);
};

/* código curto do aparelho: 8 chars (5 bytes do SHA-256 do id local) */
async function deviceCode(seed) {
  const digest = await sha(`brasa|${seed}`);
  const code = b32encode(digest.slice(0, 5)).slice(0, 8);
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

const normalizeCode = (code) => String(code || '').toUpperCase().replace(/[^A-Z2-9]/g, '');

/* 2 bytes derivados do CÓDIGO (é ele que o app mostra e o gerador digita) */
async function deviceBytes(code) {
  const digest = await sha(`brasa-code|${normalizeCode(code)}`);
  return [digest[0], digest[1]];
}

async function makeKey({ device, screens = 1 } = {}) {
  if (!device) throw new Error('device obrigatório');

  const dev = await deviceBytes(device);
  const nonce = crypto.getRandomValues(new Uint8Array(0));

  const payload = new Uint8Array(6);
  payload[0] = 1;
  payload[1] = screens & 255;
  payload[2] = (UNLIMITED >> 8) & 255;
  payload[3] = UNLIMITED & 255;
  payload[4] = dev[0];
  payload[5] = dev[1];

  const mac = await hmac(payload);
  const full = new Uint8Array(9);
  full.set(payload, 0);
  full.set(mac, 6);

  return b32encode(full).slice(0, 15).match(/.{1,5}/g).join('-');
}

async function checkKey(raw, device) {
  if (!raw) return { ok: false, reason: 'vazia' };

  const body = String(raw).toUpperCase().replace(/^BRASA-?/, '').replace(/[^A-Z2-9]/g, '');
  const bytes = b32decode(body);
  if (!bytes || bytes.length < 9) return { ok: false, reason: 'formato' };

  const payload = bytes.slice(0, 6);
  const mac = bytes.slice(6, 9);
  const expect = await hmac(payload);

  for (let i = 0; i < 3; i++) {
    if (mac[i] !== expect[i]) return { ok: false, reason: 'assinatura' };
  }

  if (device) {
    const dev = await deviceBytes(device);
    if (payload[4] !== dev[0] || payload[5] !== dev[1]) {
      return { ok: false, reason: 'outro aparelho' };
    }
  }

  const screens = payload[1] || 1;
  const expiryDay = (payload[2] << 8) | payload[3];
  const unlimited = expiryDay === UNLIMITED;
  const expiresAt = unlimited ? null : new Date(EPOCH + expiryDay * 86400000);
  const daysLeft = unlimited ? Infinity : Math.ceil((expiresAt - new Date()) / 86400000);

  return {
    ok: unlimited || daysLeft > 0,
    reason: (unlimited || daysLeft > 0) ? null : 'expirada',
    plan: unlimited ? 'ilimitado' : 'limitado',
    screens,
    unlimited,
    expiresAt,
    daysLeft,
  };
}

if (typeof window !== 'undefined') {
  window.BRASA_KEYS = { makeKey, checkKey, deviceCode, deviceBytes };
}
