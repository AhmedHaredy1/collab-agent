// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent
// Local profile: non-secret config in config.json, secrets in the OS credential store.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Identity } from './crypto.js';

export interface SharePolicy {
  /** Largest outbound message (text plus attachments) in bytes. */
  maxBytes: number;
  /** Block outbound content that looks like a credential until the human confirms. */
  blockSecrets: boolean;
  /** Extra case-insensitive regular expressions that must never leave this machine. */
  denyPatterns: string[];
}

export interface Config {
  relayUrl: string;
  orgId: string;
  orgName: string;
  agentId: string;
  displayName: string;
  email: string;
  signPub: string;
  encPub: string;
  /** Seconds between relay polls when channel push is enabled. */
  pollSeconds: number;
  sharePolicy: SharePolicy;
}

export interface Secrets {
  identity: Identity;
  /** Organisation key: blinds landscape tokens and encrypts directory entries. Never sent to the relay. */
  orgKey: string;
}

export const DEFAULT_SHARE_POLICY: SharePolicy = { maxBytes: 64_000, blockSecrets: true, denyPatterns: [] };

/** COLLAB_HOME lets two profiles live on one machine (used by the tests and by demos). */
export function homeDir(): string {
  const dir = process.env.COLLAB_HOME ?? join(homedir(), '.collab-agent');
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function isInitialised(home = homeDir()): boolean {
  return existsSync(join(home, 'config.json'));
}

export function loadConfig(home = homeDir()): Config {
  const cfg = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as Config;
  return { ...cfg, sharePolicy: { ...DEFAULT_SHARE_POLICY, ...cfg.sharePolicy } };
}

export function saveConfig(cfg: Config, home = homeDir()): void {
  writeFileSync(join(home, 'config.json'), JSON.stringify(cfg, null, 2));
}

const SERVICE = 'collab-agent';
const useFile = () => process.env.COLLAB_KEYSTORE === 'file';

export async function saveSecrets(agentId: string, secrets: Secrets, home = homeDir()): Promise<'keyring' | 'file'> {
  const blob = JSON.stringify(secrets);
  if (!useFile()) {
    try {
      const { Entry } = await import('@napi-rs/keyring');
      new Entry(SERVICE, agentId).setPassword(blob);
      return 'keyring';
    } catch {
      // No usable credential store on this machine: fall through to a user-only file.
    }
  }
  const file = join(home, 'secrets.json');
  writeFileSync(file, blob, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    /* Windows ignores POSIX modes; the file still sits under the user's profile. */
  }
  return 'file';
}

export async function loadSecrets(agentId: string, home = homeDir()): Promise<Secrets> {
  const file = join(home, 'secrets.json');
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')) as Secrets;
  const { Entry } = await import('@napi-rs/keyring');
  const blob = new Entry(SERVICE, agentId).getPassword();
  if (!blob) throw new Error('Private keys not found in the OS credential store. Run `collab-agent init` again on this machine.');
  return JSON.parse(blob) as Secrets;
}
