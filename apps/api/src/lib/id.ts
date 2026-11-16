import { randomBytes, randomUUID } from 'node:crypto';

/** URL 安全的短 ID（用于接收码、文件名等对外暴露的标识） */
const ALPHABET = '23456789abcdefghijkmnpqrstuvwxyz'; // 去掉易混淆字符

export function shortCode(length = 8): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += ALPHABET[bytes[i]! % ALPHABET.length];
  }
  return out;
}

export function uuid(): string {
  return randomUUID();
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function nowIso(): string {
  return new Date().toISOString();
}
