import crypto from 'node:crypto';

function deriveAesKey(masterSecret: string): Buffer {
  return crypto.createHash('sha256').update(masterSecret).digest();
}

export function encryptSecret(plaintext: string, masterSecret: string): string {
  const key = deriveAesKey(masterSecret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
}

export function decryptSecret(encoded: string, masterSecret: string): string {
  const parts = encoded.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Invalid encrypted secret format');
  }
  const key = deriveAesKey(masterSecret);
  const iv = Buffer.from(parts[1], 'base64');
  const tag = Buffer.from(parts[2], 'base64');
  const ciphertext = Buffer.from(parts[3], 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

export function maskSecret(raw: string | null | undefined): string {
  const s = (raw ?? '').trim();
  if (!s) return '';
  if (s.length <= 10) return '••••••••';
  const head = s.slice(0, Math.min(5, Math.floor(s.length / 3)));
  const tail = s.slice(-4);
  return `${head}••••${tail}`;
}
