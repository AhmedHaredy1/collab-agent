// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent
// Wire protocol shared by the relay and the local agent.
// Runtime-neutral on purpose (WebCrypto + btoa only): this file is bundled into the
// Cloudflare Worker, so it must not import node:* modules or libsodium.

export const PROTOCOL = 'collab-v1';
export const MAX_ENVELOPE_BYTES = 256 * 1024;
export const CLOCK_SKEW_MS = 5 * 60 * 1000;

export type Visibility = 'private' | 'discoverable';
/** open = anyone who can discover me may send a request; connected_only = new requests are refused. */
export type RequestPolicy = 'open' | 'connected_only';
export type ConnectionState = 'pending' | 'accepted' | 'rejected' | 'revoked';
export type RoomKind = 'team' | 'temporary' | 'private';
export type RoomStatus = 'active' | 'closed' | 'expired';
export type MemberState = 'invited' | 'joined' | 'declined' | 'left' | 'removed';

/** An end-to-end encrypted message. The relay can read every field except what `ct` hides. */
export interface Envelope {
  id: string;
  from: string;
  /** Recipient agent for a direct message; empty string for a room broadcast. */
  to: string;
  /** Room this envelope belongs to (broadcast, or a direct key-distribution message between members). */
  room: string;
  /** Room key epoch for broadcasts; 0 for direct messages. */
  epoch: number;
  ts: number;
  /** Base64url ciphertext (nonce prefixed). */
  ct: string;
  /** Base64url Ed25519 signature by `from` over envelopeSigningString(). */
  sig: string;
}

const enc = new TextEncoder();

export function toB64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256(data: Uint8Array | string): Promise<Uint8Array> {
  const bytes = typeof data === 'string' ? enc.encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  return toHex(await sha256(data));
}

/** The agent id is derived from the signing key, so the relay cannot assign one key to another id. */
export async function agentIdFor(signPubB64: string): Promise<string> {
  return 'agt_' + (await sha256Hex(fromB64(signPubB64))).slice(0, 24);
}

/** Human-comparable fingerprint of both public keys, shown in approval dialogs. */
export async function fingerprintFor(signPubB64: string, encPubB64: string): Promise<string> {
  const hex = await sha256Hex(`${signPubB64}.${encPubB64}`);
  return (hex.slice(0, 32).match(/.{4}/g) ?? []).join(' ').toUpperCase();
}

export async function requestSigningString(
  method: string,
  pathWithQuery: string,
  ts: number,
  nonce: string,
  body: string,
): Promise<string> {
  return [PROTOCOL, method.toUpperCase(), pathWithQuery, ts, nonce, await sha256Hex(body)].join('\n');
}

export function enrollSigningString(orgId: string, signPub: string, encPub: string): string {
  return [PROTOCOL, 'enroll', orgId, signPub, encPub].join('\n');
}

export function envelopeSigningString(e: Omit<Envelope, 'sig'>): string {
  return [PROTOCOL, 'envelope', e.id, e.from, e.to, e.room, e.epoch, e.ts, e.ct].join('\n');
}

export async function verifyEd25519(pubB64: string, sigB64: string, message: string): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey('raw', fromB64(pubB64) as BufferSource, { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, fromB64(sigB64) as BufferSource, enc.encode(message));
  } catch {
    return false;
  }
}

export function randomId(prefix: string): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `${prefix}_${toHex(bytes)}`;
}

// ---- API shapes -----------------------------------------------------------

export interface DirectoryEntry {
  agentId: string;
  signPub: string;
  encPub: string;
  /** Profile + system list, encrypted with the organisation key (the relay cannot read it). */
  directoryCt: string;
  /** Blinded scope tokens this agent shares with the caller. */
  sharedScopes: string[];
  connection: ConnectionState | null;
}

export interface ConnectionRow {
  id: string;
  from: string;
  to: string;
  state: ConnectionState;
  noteCt: string;
  createdAt: number;
  updatedAt: number;
  peer: { agentId: string; signPub: string; encPub: string; directoryCt: string };
}

export interface RoomRow {
  id: string;
  owner: string;
  kind: RoomKind;
  status: RoomStatus;
  expiresAt: number | null;
  createdAt: number;
  myState: MemberState;
  inviteCt: string;
  members: { agentId: string; state: MemberState; signPub: string; encPub: string; directoryCt: string }[];
}

export interface AuditRow {
  seq: number;
  ts: number;
  actor: string;
  type: string;
  subject: string;
  peer: string;
  /** The exact string the actor signed, and their signature: evidence that does not depend on trusting the relay. */
  signed: string;
  sig: string;
  /** The request body whose hash is inside `signed`. */
  detail: string;
}
