// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent
// All private-key operations happen here, on the developer's machine.
import { createHmac } from 'node:crypto';
import _sodium from 'libsodium-wrappers';
import { fromB64, toB64 } from '../shared/protocol.js';

await _sodium.ready;
const sodium = _sodium;

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

export interface Identity {
  signPub: string;
  signSec: string;
  encPub: string;
  encSec: string;
}

export function generateIdentity(): Identity {
  const sign = sodium.crypto_sign_keypair();
  const box = sodium.crypto_box_keypair();
  return { signPub: toB64(sign.publicKey), signSec: toB64(sign.privateKey), encPub: toB64(box.publicKey), encSec: toB64(box.privateKey) };
}

export function randomKey(): string {
  return toB64(sodium.randombytes_buf(sodium.crypto_secretbox_KEYBYTES));
}

export function randomToken(bytes = 24): string {
  return toB64(sodium.randombytes_buf(bytes));
}

export function sign(message: string, signSec: string): string {
  return toB64(sodium.crypto_sign_detached(utf8.encode(message), fromB64(signSec)));
}

export function verify(message: string, sig: string, signPub: string): boolean {
  try {
    return sodium.crypto_sign_verify_detached(fromB64(sig), utf8.encode(message), fromB64(signPub));
  } catch {
    return false;
  }
}

/** Authenticated public-key encryption to one recipient (X25519 + XSalsa20-Poly1305). */
export function boxEncrypt(plain: string, recipientEncPub: string, myEncSec: string): string {
  const nonce = sodium.randombytes_buf(sodium.crypto_box_NONCEBYTES);
  const ct = sodium.crypto_box_easy(utf8.encode(plain), nonce, fromB64(recipientEncPub), fromB64(myEncSec));
  return toB64(concat(nonce, ct));
}

export function boxDecrypt(ctB64: string, senderEncPub: string, myEncSec: string): string {
  const raw = fromB64(ctB64);
  const n = sodium.crypto_box_NONCEBYTES;
  return fromUtf8.decode(sodium.crypto_box_open_easy(raw.subarray(n), raw.subarray(0, n), fromB64(senderEncPub), fromB64(myEncSec)));
}

/** Symmetric encryption with a shared key (organisation directory, room messages). */
export function secretEncrypt(plain: string, key: string): string {
  const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
  return toB64(concat(nonce, sodium.crypto_secretbox_easy(utf8.encode(plain), nonce, fromB64(key))));
}

export function secretDecrypt(ctB64: string, key: string): string {
  const raw = fromB64(ctB64);
  const n = sodium.crypto_secretbox_NONCEBYTES;
  return fromUtf8.decode(sodium.crypto_secretbox_open_easy(raw.subarray(n), raw.subarray(0, n), fromB64(key)));
}

/**
 * Blinded scope token. The relay can match equal tokens but cannot turn one back into a
 * landscape name, because the HMAC key is the organisation key it never receives.
 */
export function scopeToken(orgKey: string, kind: string, value: string): string {
  return createHmac('sha256', Buffer.from(fromB64(orgKey))).update(`${kind}|${value.trim().toUpperCase()}`).digest('hex').slice(0, 40);
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}
