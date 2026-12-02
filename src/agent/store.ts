// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent
// Local state. Plaintext lives only here, on the developer's own disk.
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS systems (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'sap', landscape TEXT NOT NULL, sid TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '', client TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT '',
  installation_no TEXT NOT NULL DEFAULT '', release TEXT NOT NULL DEFAULT '',
  mcp_server TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS capabilities (tag TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS peers (
  agent_id TEXT PRIMARY KEY, sign_pub TEXT NOT NULL, enc_pub TEXT NOT NULL, display_name TEXT NOT NULL DEFAULT '',
  fingerprint TEXT NOT NULL, trust TEXT NOT NULL, pinned_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS convs (
  id TEXT PRIMARY KEY, peer TEXT NOT NULL DEFAULT '', room TEXT NOT NULL DEFAULT '', topic TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'consultation', created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, conv TEXT NOT NULL, sender TEXT NOT NULL, dir TEXT NOT NULL, kind TEXT NOT NULL,
  body TEXT NOT NULL, ts INTEGER NOT NULL, read INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS messages_conv ON messages(conv, ts);
CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY, conv TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL,
  proposed_by TEXT NOT NULL, agreed_by TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, conv TEXT NOT NULL, plan_id TEXT NOT NULL DEFAULT '', source TEXT NOT NULL, dest TEXT NOT NULL,
  title TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL, progress TEXT NOT NULL DEFAULT '[]',
  result TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS room_keys (room TEXT NOT NULL, epoch INTEGER NOT NULL, key TEXT NOT NULL, PRIMARY KEY (room, epoch));
CREATE TABLE IF NOT EXISTS room_meta (room TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', purpose TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, type TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS held (id TEXT PRIMARY KEY, envelope TEXT NOT NULL, ts INTEGER NOT NULL);
`;

export class Store {
  private db: DatabaseSync;

  constructor(home: string) {
    this.db = new DatabaseSync(home === ':memory:' ? ':memory:' : join(home, 'state.db'));
    // The MCP server, the hook and the CLI can open this file at the same time.
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
  }

  run(sql: string, ...params: unknown[]): void {
    this.db.prepare(sql).run(...(params as never[]));
  }

  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
    return this.db.prepare(sql).all(...(params as never[])) as T[];
  }

  get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T | undefined {
    return this.db.prepare(sql).get(...(params as never[])) as T | undefined;
  }

  kvGet(k: string): string | undefined {
    return this.get<{ v: string }>('SELECT v FROM kv WHERE k = ?', k)?.v;
  }

  kvSet(k: string, v: string): void {
    this.run('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v);
  }

  audit(type: string, detail: unknown = ''): void {
    this.run('INSERT INTO audit (ts, type, detail) VALUES (?,?,?)', Date.now(), type, typeof detail === 'string' ? detail : JSON.stringify(detail));
  }

  close(): void {
    this.db.close();
  }
}
