// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent
// Storage abstraction for the relay. Both backends are SQLite dialects (Cloudflare D1 in
// production, node:sqlite for self-hosting and tests), so the same SQL runs on each.

export interface SqlDriver {
  run(sql: string, params?: unknown[]): Promise<void>;
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

export async function first<T>(db: SqlDriver, sql: string, params: unknown[] = []): Promise<T | undefined> {
  return (await db.all<T>(sql, params))[0];
}

export const SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS orgs (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, enrol_hash TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS agents (
     id TEXT PRIMARY KEY, org_id TEXT NOT NULL, sign_pub TEXT NOT NULL, enc_pub TEXT NOT NULL,
     directory_ct TEXT NOT NULL DEFAULT '', visibility TEXT NOT NULL DEFAULT 'private',
     request_policy TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS agents_org ON agents(org_id)`,
  `CREATE TABLE IF NOT EXISTS scopes (
     agent_id TEXT NOT NULL, token TEXT NOT NULL, PRIMARY KEY (agent_id, token))`,
  `CREATE INDEX IF NOT EXISTS scopes_token ON scopes(token)`,
  `CREATE TABLE IF NOT EXISTS connections (
     id TEXT PRIMARY KEY, lo TEXT NOT NULL, hi TEXT NOT NULL, a_from TEXT NOT NULL, a_to TEXT NOT NULL,
     state TEXT NOT NULL, note_ct TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL, UNIQUE (lo, hi))`,
  `CREATE TABLE IF NOT EXISTS rooms (
     id TEXT PRIMARY KEY, org_id TEXT NOT NULL, owner TEXT NOT NULL, kind TEXT NOT NULL,
     status TEXT NOT NULL, expires_at INTEGER, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS room_members (
     room_id TEXT NOT NULL, agent_id TEXT NOT NULL, state TEXT NOT NULL, invite_ct TEXT NOT NULL DEFAULT '',
     updated_at INTEGER NOT NULL, PRIMARY KEY (room_id, agent_id))`,
  `CREATE INDEX IF NOT EXISTS room_members_agent ON room_members(agent_id)`,
  `CREATE TABLE IF NOT EXISTS mailbox (
     seq INTEGER PRIMARY KEY AUTOINCREMENT, recipient TEXT NOT NULL, sender TEXT NOT NULL,
     room TEXT NOT NULL DEFAULT '', envelope TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS mailbox_recipient ON mailbox(recipient, seq)`,
  `CREATE TABLE IF NOT EXISTS events (
     seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, org_id TEXT NOT NULL, actor TEXT NOT NULL,
     type TEXT NOT NULL, subject TEXT NOT NULL DEFAULT '', peer TEXT NOT NULL DEFAULT '',
     signed TEXT NOT NULL DEFAULT '', sig TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '')`,
  `CREATE INDEX IF NOT EXISTS events_actor ON events(actor, seq)`,
  `CREATE INDEX IF NOT EXISTS events_peer ON events(peer, seq)`,
  `CREATE TABLE IF NOT EXISTS nonces (
     agent_id TEXT NOT NULL, nonce TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (agent_id, nonce))`,
];

export async function migrate(db: SqlDriver): Promise<void> {
  for (const stmt of SCHEMA) await db.run(stmt);
}
