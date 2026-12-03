// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent
// Wire protocol shared by the relay and the local agent.
// Runtime-neutral on purpose (WebCrypto + btoa only): this file is bundled into the
// Cloudflare Worker, so it must not import node:* modules or libsodium.
export const PROTOCOL = 'collab-v1';
export const MAX_ENVELOPE_BYTES = 256 * 1024;
export const CLOCK_SKEW_MS = 5 * 60 * 1000;
const enc = new TextEncoder();
export function toB64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function fromB64(s) {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++)
        out[i] = bin.charCodeAt(i);
    return out;
}
export function toHex(bytes) {
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
export async function sha256(data) {
    const bytes = typeof data === 'string' ? enc.encode(data) : data;
    return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}
export async function sha256Hex(data) {
    return toHex(await sha256(data));
}
/** The agent id is derived from the signing key, so the relay cannot assign one key to another id. */
export async function agentIdFor(signPubB64) {
    return 'agt_' + (await sha256Hex(fromB64(signPubB64))).slice(0, 24);
}
/** Human-comparable fingerprint of both public keys, shown in approval dialogs. */
export async function fingerprintFor(signPubB64, encPubB64) {
    const hex = await sha256Hex(`${signPubB64}.${encPubB64}`);
    return (hex.slice(0, 32).match(/.{4}/g) ?? []).join(' ').toUpperCase();
}
export async function requestSigningString(method, pathWithQuery, ts, nonce, body) {
    return [PROTOCOL, method.toUpperCase(), pathWithQuery, ts, nonce, await sha256Hex(body)].join('\n');
}
export function enrollSigningString(orgId, signPub, encPub) {
    return [PROTOCOL, 'enroll', orgId, signPub, encPub].join('\n');
}
export function envelopeSigningString(e) {
    return [PROTOCOL, 'envelope', e.id, e.from, e.to, e.room, e.epoch, e.ts, e.ct].join('\n');
}
export async function verifyEd25519(pubB64, sigB64, message) {
    try {
        const key = await crypto.subtle.importKey('raw', fromB64(pubB64), { name: 'Ed25519' }, false, ['verify']);
        return await crypto.subtle.verify({ name: 'Ed25519' }, key, fromB64(sigB64), enc.encode(message));
    }
    catch {
        return false;
    }
}
export function randomId(prefix) {
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    return `${prefix}_${toHex(bytes)}`;
}
//# sourceMappingURL=protocol.js.map