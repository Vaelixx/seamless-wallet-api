import crypto from 'node:crypto';
import { config } from '../config/env';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTE_LENGTH = 12;
const AUTH_TAG_BYTE_LENGTH = 16;
const HEX_IV_REGEX = /^[0-9a-fA-F]{24}$/;
const HEX_TAG_REGEX = /^[0-9a-fA-F]{32}$/;
const HEX_BODY_REGEX = /^(?:[0-9a-fA-F]{2})*$/;
const HEX_SHA256_REGEX = /^[0-9a-fA-F]{64}$/;

/**
 * Encrypts plaintext with AES-256-GCM using a fresh 12-byte IV.
 * Output format: `ivHex:authTagHex:ciphertextHex`
 */
export function encrypt(plaintext: string): string {
  const iv = crypto.randomBytes(IV_BYTE_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, config.ENCRYPTION_KEY, iv, {
    authTagLength: AUTH_TAG_BYTE_LENGTH,
  });

  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypts `ivHex:authTagHex:ciphertextHex` produced by `encrypt()`.
 * Enforces 12-byte IV and 16-byte GCM authentication tag to prevent tag-truncation attacks.
 */
export function decrypt(ciphertext: string): string {
  const parts = ciphertext.split(':');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted payload: expected iv:authTag:encryptedData');
  }

  const [ivHex, authTagHex, encryptedHex] = parts as [string, string, string];
  if (!HEX_IV_REGEX.test(ivHex) || !HEX_TAG_REGEX.test(authTagHex) || !HEX_BODY_REGEX.test(encryptedHex)) {
    throw new Error('Malformed encrypted payload: invalid hex encoding or segment length');
  }

  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const encrypted = Buffer.from(encryptedHex, 'hex');

  const decipher = crypto.createDecipheriv(ALGORITHM, config.ENCRYPTION_KEY, iv, {
    authTagLength: AUTH_TAG_BYTE_LENGTH,
  });
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return decrypted.toString('utf8');
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function verifyTokenHash(token: string, expectedHashHex: string): boolean {
  if (!HEX_SHA256_REGEX.test(expectedHashHex)) {
    return false;
  }
  const actualDigest = crypto.createHash('sha256').update(token, 'utf8').digest();
  const expectedDigest = Buffer.from(expectedHashHex, 'hex');
  return actualDigest.length === expectedDigest.length && crypto.timingSafeEqual(actualDigest, expectedDigest);
}
